import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthSessionId,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  GitCommandError,
  GitRemoteAuthPermitError,
  type ServerProvider,
  type SourceControlProviderError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as GitCommitPanel from "./GitCommitPanel.ts";
import * as GitManager from "./GitManager.ts";
import * as GitRemoteAuthService from "./GitRemoteAuthService.ts";
import * as GitTransientCredentialService from "./GitTransientCredentialService.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

interface HttpGitServerOptions {
  readonly repoRoot: string;
  readonly gitHttpBackend: string;
  readonly validUser: string;
  readonly validPass: string;
  allowPublicGet?: boolean;
  denyAllWith403?: boolean;
  onBeforeReceivePack?: () => void;
}

interface StartedHttpGitServer {
  readonly baseUrl: string;
  readonly authCalls: string[];
  readonly setAllowPublicGet: (allow: boolean) => void;
}

function startHttpGitServer(
  opts: HttpGitServerOptions,
): Effect.Effect<
  StartedHttpGitServer,
  never,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const authCalls: string[] = [];

    const handleRequest = Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const [pathname = "/", queryString = ""] = req.url.split("?");

      if (opts.denyAllWith403) {
        return HttpServerResponse.text("Permission denied", { status: 403 });
      }

      const isWrite =
        pathname.includes("git-receive-pack") || queryString.includes("service=git-receive-pack");

      if (!opts.allowPublicGet || isWrite) {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Basic ")) {
          authCalls.push("missing");
          return HttpServerResponse.text("Authentication required", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="T3 Git Test"' },
          });
        }
        const decoded = Buffer.from(authHeader.slice("Basic ".length), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        const user = sep >= 0 ? decoded.slice(0, sep) : decoded;
        const pass = sep >= 0 ? decoded.slice(sep + 1) : "";
        authCalls.push(
          user === opts.validUser && pass === opts.validPass ? `ok:${user}` : `bad:${user}`,
        );
        if (user !== opts.validUser || pass !== opts.validPass) {
          return HttpServerResponse.text("Invalid credentials", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="T3 Git Test"' },
          });
        }
      }

      if (pathname.includes("git-receive-pack") && req.method === "POST") {
        opts.onBeforeReceivePack?.();
      }

      const bodyArrayBuffer = yield* req.arrayBuffer.pipe(Effect.orDie);
      const bodyBuffer = Buffer.from(bodyArrayBuffer);

      const raw = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(opts.gitHttpBackend, [], {
              env: {
                GIT_PROJECT_ROOT: opts.repoRoot,
                GIT_HTTP_EXPORT_ALL: "1",
                PATH_INFO: pathname,
                QUERY_STRING: queryString,
                REQUEST_METHOD: req.method,
                CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
                CONTENT_LENGTH: String(bodyBuffer.length),
                REMOTE_USER: opts.validUser,
              },
              forceKillAfter: "2 seconds",
            }),
          );
          const [, outChunks] = yield* Effect.all(
            [
              Stream.run(Stream.make(new Uint8Array(bodyBuffer)), child.stdin),
              Stream.runCollect(child.stdout),
            ],
            { concurrency: "unbounded" },
          );
          yield* child.exitCode;
          return Buffer.concat(outChunks.map((chunk) => Buffer.from(chunk)));
        }),
      ).pipe(Effect.orDie);

      const crlfSep = raw.indexOf("\r\n\r\n");
      const lfSep = raw.indexOf("\n\n");
      const sepIdx = crlfSep >= 0 && (lfSep < 0 || crlfSep < lfSep) ? crlfSep : lfSep;
      const headerLen = crlfSep >= 0 && sepIdx === crlfSep ? 4 : 2;
      const headerBlock = sepIdx >= 0 ? raw.subarray(0, sepIdx).toString("utf8") : "";
      const body = sepIdx >= 0 ? raw.subarray(sepIdx + headerLen) : raw;

      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of headerBlock.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if (k.toLowerCase() === "status") {
          status = Number.parseInt(v.split(" ")[0] ?? "200", 10) || 200;
        } else {
          headers[k] = v;
        }
      }
      return HttpServerResponse.uint8Array(new Uint8Array(body), { status, headers });
    });

    const built = yield* Layer.build(
      HttpServer.serve(handleRequest).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    ).pipe(Effect.orDie);
    const httpServer = Context.get(built, HttpServer.HttpServer);
    const addr = httpServer.address;
    if (addr._tag !== "InetAddressV4" && addr._tag !== "InetAddressV6") {
      return yield* Effect.die(new Error("Failed to bind test HTTP Git server"));
    }
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      authCalls,
      setAllowPublicGet: (allow: boolean) => {
        opts.allowPublicGet = allow;
      },
    };
  });
}

function makeTestLayers(isolatedEnv: NodeJS.ProcessEnv) {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Environment, isolatedEnv),
  );
  const serverConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-remote-auth-test-",
  }).pipe(Layer.provide(platform));

  const vcsDriver = GitVcsDriver.layer.pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(serverConfig),
    Layer.provideMerge(platform),
  );

  const vcsRegistry = Layer.effect(
    VcsDriverRegistry.VcsDriverRegistry,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return {
        resolve: (input: { readonly cwd: string }) =>
          Effect.succeed({
            kind: "git",
            repository: {
              kind: "git",
              rootPath: input.cwd,
              commonDir: path.join(input.cwd, ".git"),
              isBare: false,
            },
          } as unknown as VcsDriverRegistry.VcsDriverHandle),
      } as unknown as VcsDriverRegistry.VcsDriverRegistry["Service"];
    }),
  ).pipe(Layer.provide(platform));

  const noopProviderRegistry = Layer.mock(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
  )({
    resolveLink: () => Effect.undefined,
    get: () =>
      Effect.fail({ _tag: "SourceControlProviderError" } as unknown as SourceControlProviderError),
    resolveHandle: () =>
      Effect.fail({ _tag: "SourceControlProviderError" } as unknown as SourceControlProviderError),
    resolve: () =>
      Effect.fail({ _tag: "SourceControlProviderError" } as unknown as SourceControlProviderError),
    discover: Effect.succeed([]),
  });

  const textGen = Layer.succeed(TextGeneration.TextGeneration, {
    generateCommitMessage: () => Effect.succeed({ subject: "test commit", body: "" }),
    generatePrContent: () => Effect.succeed({ title: "pr", body: "" }),
    generateBranchName: () => Effect.succeed({ branch: "feat" }),
    generateThreadTitle: () => Effect.succeed({ title: "thread" }),
  } as unknown as TextGeneration.TextGeneration["Service"]);

  const stores = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  const gitManager = GitManager.layer.pipe(
    Layer.provide(stores),
    Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
    Layer.provide(
      Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([] as ReadonlyArray<ServerProvider>),
      }),
    ),
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provide(textGen),
    Layer.provide(noopProviderRegistry),
    Layer.provideMerge(vcsDriver),
    Layer.provideMerge(serverConfig),
    Layer.provideMerge(platform),
  );

  const gitWorkflow = GitWorkflowService.layer.pipe(
    Layer.provideMerge(vcsRegistry),
    Layer.provideMerge(gitManager),
    Layer.provideMerge(vcsDriver),
    Layer.provideMerge(platform),
  );

  const gitPanel = GitCommitPanel.layer.pipe(
    Layer.provide(
      Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
    ),
    Layer.provideMerge(vcsDriver),
    Layer.provideMerge(platform),
  );

  const credService = GitTransientCredentialService.layer.pipe(Layer.provideMerge(platform));

  const remoteAuth = GitRemoteAuthService.layer.pipe(
    Layer.provideMerge(credService),
    Layer.provideMerge(gitPanel),
    Layer.provideMerge(gitWorkflow),
    Layer.provideMerge(vcsDriver),
    Layer.provideMerge(platform),
  );

  return remoteAuth;
}

const SESSION_A = "auth-session-a" as AuthSessionId;
const SESSION_B = "auth-session-b" as AuthSessionId;

function setupHttpRepoPair(input: {
  readonly serverOpts?: Partial<HttpGitServerOptions>;
  readonly helperLine?: string;
}): Effect.Effect<
  {
    readonly tmpDir: string;
    readonly bareRepo: string;
    readonly localRepo: string;
    readonly gitConfigGlobal: string;
    readonly credStoreFile: string;
    readonly remoteUrl: string;
    readonly server: StartedHttpGitServer;
    readonly gitExec: (
      args: ReadonlyArray<string>,
      cwd?: string,
    ) => Effect.Effect<string, GitCommandError>;
  },
  GitCommandError,
  | Scope.Scope
  | FileSystem.FileSystem
  | Path.Path
  | GitVcsDriver.GitVcsDriver
  | ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;

    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-auth-repo-" }).pipe(
      Effect.flatMap((d) => fs.realPath(d)),
      Effect.orDie,
    );
    const gitHttpRoot = path.join(tmpDir, "http-root");
    const bareRepo = path.join(gitHttpRoot, "repo.git");
    const localRepo = path.join(tmpDir, "local");
    const gitConfigGlobal = path.join(tmpDir, "gitconfig");
    const credStoreFile = path.join(tmpDir, "git-credentials");

    yield* fs.makeDirectory(bareRepo, { recursive: true }).pipe(Effect.orDie);
    yield* fs.makeDirectory(localRepo, { recursive: true }).pipe(Effect.orDie);
    yield* fs.writeFileString(gitConfigGlobal, input.helperLine ?? "").pipe(Effect.orDie);

    const gitExec = (args: ReadonlyArray<string>, cwd = localRepo) =>
      driver
        .execute({ operation: "test.setup", cwd, args: [...args] })
        .pipe(Effect.map((r) => r.stdout.trim()));

    yield* gitExec(["init", "--bare", "--initial-branch=main", "--template="], bareRepo);
    yield* gitExec(["config", "http.receivepack", "true"], bareRepo);

    yield* gitExec(["init", "--initial-branch=main", "--template="], localRepo);
    yield* gitExec(["config", "user.name", "Tester"], localRepo);
    yield* gitExec(["config", "user.email", "tester@example.invalid"], localRepo);
    yield* fs.writeFileString(path.join(localRepo, "file.txt"), "base\n").pipe(Effect.orDie);
    yield* gitExec(["add", "file.txt"], localRepo);
    yield* gitExec(["commit", "-m", "initial"], localRepo);
    yield* gitExec(["push", bareRepo, "main:main"], localRepo);

    const gitExecPath = yield* gitExec(["--exec-path"], localRepo);
    const gitHttpBackend = path.join(gitExecPath, "git-http-backend");

    const server = yield* startHttpGitServer({
      repoRoot: gitHttpRoot,
      gitHttpBackend,
      validUser: "alice",
      validPass: "GOOD_SENTINEL_PASS_7788",
      ...input.serverOpts,
    });
    const remoteUrl = `${server.baseUrl}/repo.git`;
    yield* gitExec(["remote", "add", "origin", remoteUrl], localRepo);
    yield* gitExec(["fetch", bareRepo, "refs/heads/main:refs/remotes/origin/main"], localRepo);
    yield* gitExec(["config", "branch.main.remote", "origin"], localRepo);
    yield* gitExec(["config", "branch.main.merge", "refs/heads/main"], localRepo);

    return {
      tmpDir,
      bareRepo,
      localRepo,
      gitConfigGlobal,
      credStoreFile,
      remoteUrl,
      server,
      gitExec,
    };
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "GitRemoteAuthService integration",
  (it) => {
    it.effect(
      "resumes failed push with valid HTTP credentials, blocks bad creds from helper, and persists good creds to isolated store",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ra-env1-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          const storeConfig = `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`;
          yield* fs.writeFileString(gitConfigGlobal, storeConfig);

          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({ helperLine: storeConfig });
            yield* fs.writeFileString(repo.gitConfigGlobal, storeConfig);

            // Local commit ahead of origin/main
            yield* fs.writeFileString(path.join(repo.localRepo, "file.txt"), "base\nv2\n");
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "v2"]);

            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const snap = yield* panel.inspect({ cwd: repo.localRepo });

            // 1. Initial push fails with 401 -> issue permit
            const rawErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snap.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);

            assert.instanceOf(rawErr, GitCommandError);
            const issuedErr = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: rawErr,
            });
            assert.isDefined(issuedErr.remoteAuth?.permitId);
            assert.strictEqual(issuedErr.remoteAuth?.category, "http_credentials");
            assert.strictEqual(issuedErr.remoteAuth?.isPlaintextHttp, true);

            // 2. Retry with WRONG secret + remember=true -> fails with reissued permit, ZERO helper write, ZERO leak
            const WRONG_SECRET = "WRONG_SENTINEL_SECRET_6655";
            const err2 = yield* authSvc
              .resume(
                {
                  permitId: issuedErr.remoteAuth!.permitId!,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make(WRONG_SECRET),
                  remember: true,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip);

            assert.instanceOf(err2, GitCommandError);
            const reissuedErr = err2 as GitCommandError;
            assert.isDefined(reissuedErr.remoteAuth?.permitId);
            assert.notStrictEqual(reissuedErr.remoteAuth?.permitId, issuedErr.remoteAuth?.permitId);
            assert.isTrue(reissuedErr.remoteAuth?.previousAttemptFailed);
            assert.notInclude(JSON.stringify(reissuedErr), WRONG_SECRET);
            assert.isFalse(yield* fs.exists(repo.credStoreFile));

            // 3. Reconnect with SAME authSessionId + VALID secret + remember=true -> succeeds & persists
            const resumed = yield* authSvc.resume(
              {
                permitId: reissuedErr.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(resumed.result.outcome._tag, "panel");
            if (resumed.result.outcome._tag === "panel") {
              assert.strictEqual(resumed.result.outcome.result.outcome, "pushed");
            }
            assert.strictEqual(resumed.result.credentialSaveStatus, "submitted");

            // Host helper now contains GOOD secret under isolated store (note repo.server port)
            const stored = yield* fs.readFileString(credStoreFile);
            assert.include(stored, "GOOD_SENTINEL_PASS_7788");
            assert.notInclude(stored, WRONG_SECRET);

            // Bare remote ref advanced to local HEAD
            const localHead = yield* repo.gitExec(["rev-parse", "HEAD"]);
            const bareHead = yield* repo.gitExec(["rev-parse", "refs/heads/main"], repo.bareRepo);
            assert.strictEqual(bareHead, localHead);
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "enforces atomic single-claim CAS, cross-session denial, state-drift abort, and missing settings-scope gating",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ra-env2-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          const storeConfig = `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`;
          yield* fs.writeFileString(gitConfigGlobal, storeConfig);

          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            let allowLiveSettingsScope = true;
            const repo = yield* setupHttpRepoPair({
              serverOpts: {
                onBeforeReceivePack: () => {
                  allowLiveSettingsScope = false;
                },
              },
            });
            yield* fs.writeFileString(path.join(repo.localRepo, "file.txt"), "drift-test\n");
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "drift commit"]);

            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const snap = yield* panel.inspect({ cwd: repo.localRepo });

            const rawErr = yield* panel
              .apply(
                { cwd: repo.localRepo, indexVersion: snap.indexVersion, action: { kind: "push" } },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);

            const issued = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: rawErr,
            });
            const permitA = issued.remoteAuth!.permitId!;

            // Cross-session access rejected
            const wrongSessionErr = yield* authSvc
              .resume(
                {
                  permitId: permitA,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                  remember: false,
                },
                {
                  sessionId: SESSION_B,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip);
            assert.instanceOf(wrongSessionErr, GitRemoteAuthPermitError);
            assert.strictEqual(
              (wrongSessionErr as GitRemoteAuthPermitError).reason,
              "session_mismatch",
            );

            // 2a. Upfront remember=true without AuthSettingsWriteScope is rejected cleanly without claiming permitA
            const deniedRememberErr = yield* authSvc
              .resume(
                {
                  permitId: permitA,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                  remember: true,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip);
            assert.instanceOf(deniedRememberErr, GitRemoteAuthPermitError);
            assert.strictEqual(
              (deniedRememberErr as GitRemoteAuthPermitError).reason,
              "permission_denied",
            );

            // 2b. Double-click concurrent CAS claim while AuthSettingsWriteScope is revoked mid-flight ->
            // exactly 1 wins push (`skipped_no_permission`, zero disk write), 1 fails CAS (`already_claimed`/`not_found`)
            const revokeDuringRun = (scope: string) =>
              scope === AuthSettingsWriteScope ? allowLiveSettingsScope : true;
            const [r1, r2] = yield* Effect.all(
              [
                authSvc
                  .resume(
                    {
                      permitId: permitA,
                      mode: "credentials",
                      username: "alice",
                      secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                      remember: true,
                    },
                    {
                      sessionId: SESSION_A,
                      scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                      hasLiveScope: revokeDuringRun,
                      isTransportConfidential: true,
                    },
                  )
                  .pipe(Effect.result),
                authSvc
                  .resume(
                    {
                      permitId: permitA,
                      mode: "credentials",
                      username: "alice",
                      secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                      remember: true,
                    },
                    {
                      sessionId: SESSION_A,
                      scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                      hasLiveScope: revokeDuringRun,
                      isTransportConfidential: true,
                    },
                  )
                  .pipe(Effect.result),
              ],
              { concurrency: 2 },
            );

            const successes = [r1, r2].filter((r) => r._tag === "Success");
            const failures = [r1, r2].filter((r) => r._tag === "Failure");
            assert.strictEqual(successes.length, 1);
            assert.strictEqual(failures.length, 1);
            if (successes[0]?._tag === "Success") {
              assert.strictEqual(
                successes[0].success.result.credentialSaveStatus,
                "skipped_no_permission",
              );
            }
            if (failures[0]?._tag === "Failure") {
              assert.instanceOf(failures[0].failure, GitRemoteAuthPermitError);
            }
            // Host helper must NOT be written because AuthSettingsWriteScope was revoked before save
            assert.isFalse(yield* fs.exists(credStoreFile));

            // Now test state drift: commit v3 -> fail push -> commit v4 while waiting -> resume must abort with state_drifted
            yield* fs.writeFileString(path.join(repo.localRepo, "file.txt"), "v3\n");
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "v3"]);
            const snap3 = yield* panel.inspect({ cwd: repo.localRepo });
            const err3 = yield* panel
              .apply(
                { cwd: repo.localRepo, indexVersion: snap3.indexVersion, action: { kind: "push" } },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const permit3 = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap3.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: err3,
            })).remoteAuth!.permitId!;

            // Simulate local commit while waiting for modal input
            yield* fs.writeFileString(path.join(repo.localRepo, "file.txt"), "v4-drift\n");
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "v4 drift"]);

            const authCountBeforeDrift = repo.server.authCalls.length;
            const driftErr = yield* authSvc
              .resume(
                {
                  permitId: permit3,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                  remember: true,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip);
            assert.instanceOf(driftErr, GitRemoteAuthPermitError);
            assert.strictEqual((driftErr as GitRemoteAuthPermitError).reason, "state_drifted");
            // Must abort before even contacting the remote HTTP server!
            assert.strictEqual(repo.server.authCalls.length, authCountBeforeDrift);
            assert.isFalse(yield* fs.exists(credStoreFile));
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "resumes stacked commit_push from push stage without creating a duplicate commit and preserves SHA on cancel",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ra-env3-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          yield* fs.writeFileString(gitConfigGlobal, "");

          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;

            // Uncommitted edit triggers commit_push -> commits locally, fails push on 401
            yield* fs.writeFileString(path.join(repo.localRepo, "stacked.txt"), "stacked change\n");
            const stackedInput1 = {
              actionId: "stacked-1",
              cwd: repo.localRepo,
              action: "commit_push" as const,
              commitMessage: "feat: local commit before push auth",
            };
            const issued = yield* workflow
              .runStackedAction(stackedInput1, {
                actionId: "stacked-1",
                remoteExecOptions: { nonInteractive: true },
                onPushAuthFailure: ({ error, branchStep, commitStep, currentBranch }) =>
                  authSvc.issuePermitForFailure({
                    kind: "stacked",
                    stackedInput: stackedInput1,
                    resumeContext: { branchStep, commitStep, currentBranch },
                    authSessionId: SESSION_A,
                    error,
                  }),
              })
              .pipe(Effect.flip);

            assert.instanceOf(issued, GitCommandError);
            const committedSha = yield* repo.gitExec(["rev-parse", "HEAD"]);
            assert.strictEqual(issued.remoteAuth?.committedSha, committedSha);

            // Resume pushes the ALREADY-created commit without creating another commit
            const resumed = yield* authSvc.resume(
              {
                permitId: issued.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: false,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(resumed.result.outcome._tag, "stacked");
            const headAfterResume = yield* repo.gitExec(["rev-parse", "HEAD"]);
            assert.strictEqual(headAfterResume, committedSha);
            const bareHead = yield* repo.gitExec(["rev-parse", "refs/heads/main"], repo.bareRepo);
            assert.strictEqual(bareHead, committedSha);
            assert.isFalse(yield* fs.exists(credStoreFile));

            // Second scenario: cancel preserves local committed SHA
            yield* fs.writeFileString(path.join(repo.localRepo, "stacked2.txt"), "second change\n");
            const stackedInput2 = {
              actionId: "stacked-2",
              cwd: repo.localRepo,
              action: "commit_push" as const,
              commitMessage: "feat: local commit preserved on cancel",
            };
            const issued2 = yield* workflow
              .runStackedAction(stackedInput2, {
                actionId: "stacked-2",
                remoteExecOptions: { nonInteractive: true },
                onPushAuthFailure: ({ error, branchStep, commitStep, currentBranch }) =>
                  authSvc.issuePermitForFailure({
                    kind: "stacked",
                    stackedInput: stackedInput2,
                    resumeContext: { branchStep, commitStep, currentBranch },
                    authSessionId: SESSION_A,
                    error,
                  }),
              })
              .pipe(Effect.flip);
            assert.instanceOf(issued2, GitCommandError);
            const sha2 = yield* repo.gitExec(["rev-parse", "HEAD"]);

            const cancelled = yield* authSvc.cancel(
              { permitId: issued2.remoteAuth!.permitId! },
              { sessionId: SESSION_A },
            );
            assert.deepEqual(cancelled, { cancelled: true, committedSha: sha2 });
            assert.strictEqual(yield* repo.gitExec(["rev-parse", "HEAD"]), sha2);
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "keeps background pullCurrentBranch non-interactive and skips helper write when public pull or merge hits conflicts",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ra-env4-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          const storeConfig = `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`;
          yield* fs.writeFileString(gitConfigGlobal, storeConfig);

          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({ helperLine: storeConfig });
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const driver = yield* GitVcsDriver.GitVcsDriver;

            // Background pull without credentials fails quickly on 401 without hanging or locking checkout permanently
            const pullErr = yield* workflow
              .pullCurrentBranch(repo.localRepo, { nonInteractive: true })
              .pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.flip);
            assert.instanceOf(pullErr, GitCommandError);

            // Foreground pull failure -> issue permit -> server opens public read -> retry_without_credentials succeeds (`skipped_up_to_date`), ZERO helper write!
            const fgPullErr = yield* workflow
              .pullCurrentBranch(repo.localRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const pullPermit = yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: repo.localRepo,
              authSessionId: SESSION_A,
              error: fgPullErr,
            });

            repo.server.setAllowPublicGet(true);
            const pullResumed = yield* authSvc.resume(
              {
                permitId: pullPermit.remoteAuth!.permitId!,
                mode: "retry_without_credentials",
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(pullResumed.result.credentialSaveStatus, "not_requested");
            assert.isFalse(yield* fs.exists(credStoreFile));
            void Option.none();
            void driver;

            // Public pull even when user enters credentials + remember=true when remote becomes public (no helper request sent!) -> ZERO helper write!
            repo.server.setAllowPublicGet(false);
            const fgPullErr2 = yield* workflow
              .pullCurrentBranch(repo.localRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const pullPermit2 = yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: repo.localRepo,
              authSessionId: SESSION_A,
              error: fgPullErr2,
            });
            repo.server.setAllowPublicGet(true);
            const publicResumed = yield* authSvc.resume(
              {
                permitId: pullPermit2.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(publicResumed.result.credentialSaveStatus, "not_requested");
            assert.isFalse(yield* fs.exists(credStoreFile));

            // Merge review_again / conflict after authenticated fetch must STILL skip host credential persistence!
            repo.server.setAllowPublicGet(false);
            const divergedDir = path.join(repo.tmpDir, "other-client");
            yield* repo.gitExec(["clone", repo.bareRepo, divergedDir], repo.tmpDir);
            yield* repo.gitExec(["config", "user.name", "Other"], divergedDir);
            yield* repo.gitExec(["config", "user.email", "other@example.invalid"], divergedDir);
            yield* fs.writeFileString(path.join(divergedDir, "file.txt"), "remote conflict side\n");
            yield* repo.gitExec(["add", "file.txt"], divergedDir);
            yield* repo.gitExec(["commit", "-m", "remote commit"], divergedDir);
            yield* repo.gitExec(["push", "origin", "main"], divergedDir);

            yield* fs.writeFileString(
              path.join(repo.localRepo, "file.txt"),
              "local conflict side\n",
            );
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "local commit"]);
            const conflictSnap = yield* panel.inspect({ cwd: repo.localRepo });
            const originMainTarget = conflictSnap.refs.find(
              (r) => r.name === "refs/remotes/origin/main",
            )!.oid;
            const mergeAction = {
              kind: "merge" as const,
              ref: "refs/remotes/origin/main",
              target: originMainTarget,
            };
            const mergeErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: conflictSnap.indexVersion,
                  action: mergeAction,
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const mergePermit = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: conflictSnap.indexVersion,
                action: mergeAction,
              },
              authSessionId: SESSION_A,
              error: mergeErr,
            });
            const reviewAgainResumed = yield* authSvc.resume(
              {
                permitId: mergePermit.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(reviewAgainResumed.result.outcome._tag, "panel");
            if (reviewAgainResumed.result.outcome._tag === "panel") {
              assert.strictEqual(reviewAgainResumed.result.outcome.result.outcome, "review_again");
            }
            assert.strictEqual(reviewAgainResumed.result.credentialSaveStatus, "not_requested");
            assert.isFalse(yield* fs.exists(credStoreFile));

            // Now inspect updated OID so fetch leaves target unchanged -> merge reaches "conflicts", STILL zero helper write!
            const conflictSnap2 = yield* panel.inspect({ cwd: repo.localRepo });
            const originMainTarget2 = conflictSnap2.refs.find(
              (r) => r.name === "refs/remotes/origin/main",
            )!.oid;
            const mergeAction2 = {
              kind: "merge" as const,
              ref: "refs/remotes/origin/main",
              target: originMainTarget2,
            };
            const mergeErr2 = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: conflictSnap2.indexVersion,
                  action: mergeAction2,
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const mergePermit2 = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: conflictSnap2.indexVersion,
                action: mergeAction2,
              },
              authSessionId: SESSION_A,
              error: mergeErr2,
            });
            const mergeResumed = yield* authSvc.resume(
              {
                permitId: mergePermit2.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(mergeResumed.result.outcome._tag, "panel");
            if (mergeResumed.result.outcome._tag === "panel") {
              assert.strictEqual(mergeResumed.result.outcome.result.outcome, "conflicts");
            }
            assert.strictEqual(mergeResumed.result.credentialSaveStatus, "not_requested");
            assert.isFalse(yield* fs.exists(credStoreFile));
            void Option.none();
            void driver;
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );
  },
);
