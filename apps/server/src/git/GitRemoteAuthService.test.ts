import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { AuthSettingsWriteScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { GitCommandError, GitRemoteAuthPermitError } from "@t3tools/contracts/git";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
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
import * as VcsAutomaticFetchInterval from "../vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import { withGitCheckoutLease, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as GitCommitPanel from "./GitCommitPanel.ts";
import * as GitManager from "./GitManager.ts";
import * as GitRemoteAuthService from "./GitRemoteAuthService.ts";
import * as GitTransientCredentialService from "./GitTransientCredentialService.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

interface HttpGitServerOptions {
  readonly repoRoot: string;
  readonly gitHttpBackend: string;
  validUser: string;
  validPass: string;
  allowPublicGet?: boolean;
  denyAllWith403?: boolean;
  onBeforeReceivePack?: () => void;
  onBeforeAuthChallenge?: () => Effect.Effect<void>;
  onBeforeReceivePackEffect?: () => Effect.Effect<void>;
}

interface StartedHttpGitServer {
  readonly baseUrl: string;
  readonly authCalls: string[];
  readonly setAllowPublicGet: (allow: boolean) => void;
  readonly setExpectedCredentials: (user: string, pass: string) => void;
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
          if (opts.onBeforeAuthChallenge) {
            yield* opts.onBeforeAuthChallenge();
          }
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
        if (opts.onBeforeReceivePackEffect) {
          yield* opts.onBeforeReceivePackEffect();
        }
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
      setExpectedCredentials: (user: string, pass: string) => {
        opts.validUser = user;
        opts.validPass = pass;
      },
    };
  });
}

function makeTestLayers(
  isolatedEnv: NodeJS.ProcessEnv,
  options?: {
    readonly spawnerLayer?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  },
) {
  const baseServices = options?.spawnerLayer
    ? Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, options.spawnerLayer)
    : Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const platform = Layer.mergeAll(
    baseServices,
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
      const makeHandle = (input: { readonly cwd: string }) =>
        ({
          kind: "git",
          repository: {
            kind: "git",
            rootPath: input.cwd,
            commonDir: path.join(input.cwd, ".git"),
            isBare: false,
          },
        }) as unknown as VcsDriverRegistry.VcsDriverHandle;
      return {
        resolve: (input: { readonly cwd: string }) => Effect.succeed(makeHandle(input)),
        detect: (input: { readonly cwd: string }) => Effect.succeed(makeHandle(input)),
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
    Layer.provide(Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false })),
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

function makeTestLayersWithBroadcaster(
  isolatedEnv: NodeJS.ProcessEnv,
  options?: {
    readonly spawnerLayer?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  },
) {
  const remoteAuth = makeTestLayers(isolatedEnv, options);
  const broadcaster = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(true),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        Effect.succeed(Duration.seconds(30)),
      ),
    ),
    Layer.provide(
      Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
        isEnabled: () => Effect.succeed(true),
      }),
    ),
    Layer.provideMerge(remoteAuth),
  );
  return broadcaster;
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
        .execute({
          operation: "test.setup",
          cwd,
          args:
            cwd === bareRepo && args[0] !== "init" && args[0] !== "--git-dir"
              ? ["--git-dir", bareRepo, ...args]
              : [...args],
        })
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

    it.effect(
      "CE-01 & CE-02: rejects expired, cancelled, and consumed permits, aborts on remote URL drift, and preserves stacked commit SHA on drift",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ce01-02-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          yield* fs.writeFileString(
            gitConfigGlobal,
            `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`,
          );
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;

            // 1. Expired permit via TestClock (zero sleep)
            yield* fs.writeFileString(path.join(repo.localRepo, "file.txt"), "exp\n");
            yield* repo.gitExec(["add", "file.txt"]);
            yield* repo.gitExec(["commit", "-m", "exp commit"]);
            const snapExp = yield* panel.inspect({ cwd: repo.localRepo });
            const errExp = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapExp.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const issuedExp = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapExp.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errExp,
            });
            yield* TestClock.adjust("11 minutes");
            const expiredReplay = yield* authSvc
              .resume(
                {
                  permitId: issuedExp.remoteAuth!.permitId!,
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
            assert.instanceOf(expiredReplay, GitRemoteAuthPermitError);
            assert.strictEqual(
              (expiredReplay as GitRemoteAuthPermitError).reason,
              "not_found_or_expired",
            );

            // 2. Cancelled permit cannot be replayed
            const snapCan = yield* panel.inspect({ cwd: repo.localRepo });
            const errCan = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapCan.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const issuedCan = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapCan.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errCan,
            });
            const cancelledRes = yield* authSvc.cancel(
              { permitId: issuedCan.remoteAuth!.permitId! },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelledRes.cancelled);
            const replayCancelled = yield* authSvc
              .resume(
                {
                  permitId: issuedCan.remoteAuth!.permitId!,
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
            assert.instanceOf(replayCancelled, GitRemoteAuthPermitError);
            assert.strictEqual((replayCancelled as GitRemoteAuthPermitError).reason, "cancelled");

            // 3. Consumed permit cannot be replayed after success
            const issuedOk = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapCan.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errCan,
            });
            yield* authSvc.resume(
              {
                permitId: issuedOk.remoteAuth!.permitId!,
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
            const replayConsumed = yield* authSvc
              .resume(
                {
                  permitId: issuedOk.remoteAuth!.permitId!,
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
              )
              .pipe(Effect.flip);
            assert.instanceOf(replayConsumed, GitRemoteAuthPermitError);
            assert.strictEqual(
              (replayConsumed as GitRemoteAuthPermitError).reason,
              "not_found_or_expired",
            );

            // 4. CE-02: Stacked commit_push HEAD drift while waiting aborts without re-running commit and preserves committedSha
            yield* fs.writeFileString(path.join(repo.localRepo, "stacked-drift.txt"), "s1\n");
            const stackedInput = {
              actionId: "stacked-drift-1",
              cwd: repo.localRepo,
              action: "commit_push" as const,
              commitMessage: "feat: initial stacked commit",
            };
            const stackedErr = yield* workflow
              .runStackedAction(stackedInput, {
                actionId: "stacked-drift-1",
                remoteExecOptions: { nonInteractive: true },
                onPushAuthFailure: ({ error, branchStep, commitStep, currentBranch }) =>
                  authSvc.issuePermitForFailure({
                    kind: "stacked",
                    stackedInput,
                    resumeContext: { branchStep, commitStep, currentBranch },
                    authSessionId: SESSION_A,
                    error,
                  }),
              })
              .pipe(Effect.flip);
            if (stackedErr._tag !== "GitCommandError") {
              return assert.fail(`expected GitCommandError, got ${stackedErr._tag}`);
            }
            const committedSha = yield* repo.gitExec(["rev-parse", "HEAD"]);
            assert.strictEqual(stackedErr.remoteAuth?.committedSha, committedSha);

            // Drift HEAD with another local commit while waiting
            yield* fs.writeFileString(path.join(repo.localRepo, "extra-drift.txt"), "s2\n");
            yield* repo.gitExec(["add", "extra-drift.txt"]);
            yield* repo.gitExec(["commit", "-m", "drift after commit_push"]);
            const driftedHead = yield* repo.gitExec(["rev-parse", "HEAD"]);

            const callsBeforeStackedDrift = repo.server.authCalls.length;
            const stackedDriftErr = yield* authSvc
              .resume(
                {
                  permitId: stackedErr.remoteAuth!.permitId!,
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
            assert.instanceOf(stackedDriftErr, GitRemoteAuthPermitError);
            assert.strictEqual(
              (stackedDriftErr as GitRemoteAuthPermitError).reason,
              "state_drifted",
            );
            assert.strictEqual(
              (stackedDriftErr as GitRemoteAuthPermitError).committedSha,
              committedSha,
            );
            assert.strictEqual(yield* repo.gitExec(["rev-parse", "HEAD"]), driftedHead);
            assert.strictEqual(repo.server.authCalls.length, callsBeforeStackedDrift);

            // 5. CE-02: Remote URL drift while waiting aborts before HTTP contact
            const snapUrl = yield* panel.inspect({ cwd: repo.localRepo });
            const errUrl = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapUrl.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const issuedUrl = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapUrl.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errUrl,
            });
            yield* repo.gitExec(["remote", "set-url", "origin", "http://127.0.0.1:9/evil.git"]);
            const callsBeforeUrlDrift = repo.server.authCalls.length;
            const urlDriftErr = yield* authSvc
              .resume(
                {
                  permitId: issuedUrl.remoteAuth!.permitId!,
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
            assert.instanceOf(urlDriftErr, GitRemoteAuthPermitError);
            assert.strictEqual((urlDriftErr as GitRemoteAuthPermitError).reason, "state_drifted");
            assert.strictEqual(repo.server.authCalls.length, callsBeforeUrlDrift);
            assert.isFalse(yield* fs.exists(credStoreFile));
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "CE-06: cancel before delivery aborts immediately, cancel after delivery reconciles safely and skips persistence",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ce06-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "git-credentials");
          yield* fs.writeFileString(
            gitConfigGlobal,
            `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`,
          );
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const challengeGate = {
              started: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
              armed: false,
            };
            const receiveGate = {
              started: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
              armed: false,
            };
            const repo = yield* setupHttpRepoPair({
              serverOpts: {
                onBeforeAuthChallenge: () =>
                  challengeGate.armed
                    ? Deferred.succeed(challengeGate.started, undefined).pipe(
                        Effect.andThen(Deferred.await(challengeGate.release)),
                      )
                    : Effect.void,
                onBeforeReceivePackEffect: () =>
                  receiveGate.armed
                    ? Deferred.succeed(receiveGate.started, undefined).pipe(
                        Effect.andThen(Deferred.await(receiveGate.release)),
                      )
                    : Effect.void,
              },
            });
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;

            yield* fs.writeFileString(path.join(repo.localRepo, "ce06.txt"), "c1\n");
            yield* repo.gitExec(["add", "ce06.txt"]);
            yield* repo.gitExec(["commit", "-m", "ce06 commit"]);
            const snap = yield* panel.inspect({ cwd: repo.localRepo });
            const rawErr = yield* panel
              .apply(
                { cwd: repo.localRepo, indexVersion: snap.indexVersion, action: { kind: "push" } },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);

            // (a) Cancel BEFORE credential delivery
            const permitBefore = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: rawErr,
            })).remoteAuth!.permitId!;

            const authCountBefore = repo.server.authCalls.length;
            challengeGate.armed = true;
            const resumeBeforeFiber = yield* authSvc
              .resume(
                {
                  permitId: permitBefore,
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
              .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(challengeGate.started);
            const cancelBeforeRes = yield* authSvc.cancel(
              { permitId: permitBefore },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelBeforeRes.cancelled);
            yield* Deferred.succeed(challengeGate.release, undefined);
            challengeGate.armed = false;

            const resumeBeforeExit = yield* Fiber.join(resumeBeforeFiber);
            assert.strictEqual(resumeBeforeExit._tag, "Failure");
            if (resumeBeforeExit._tag === "Failure") {
              assert.instanceOf(resumeBeforeExit.failure, GitRemoteAuthPermitError);
              assert.strictEqual(
                (resumeBeforeExit.failure as GitRemoteAuthPermitError).reason,
                "cancelled",
              );
            }
            // No authenticated HTTP call was ever sent
            assert.isFalse(
              repo.server.authCalls.slice(authCountBefore).some((c) => c === "ok:alice"),
            );
            assert.isFalse(yield* fs.exists(credStoreFile));

            // (b) Cancel AFTER credential delivery -> safe reconciliation + persistence skipped
            const permitAfter = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: rawErr,
            })).remoteAuth!.permitId!;

            receiveGate.armed = true;
            const resumeAfterFiber = yield* authSvc
              .resume(
                {
                  permitId: permitAfter,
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
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(receiveGate.started);
            const cancelAfterRes = yield* authSvc.cancel(
              { permitId: permitAfter },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelAfterRes.cancelled);
            yield* Deferred.succeed(receiveGate.release, undefined);
            receiveGate.armed = false;

            const resumeAfterResult = yield* Fiber.join(resumeAfterFiber);
            assert.strictEqual(resumeAfterResult.result.outcome._tag, "panel");
            assert.strictEqual(resumeAfterResult.result.credentialSaveStatus, "not_requested");
            assert.isFalse(yield* fs.exists(credStoreFile));
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "CE-08: holds zero locks while waiting, avoids self-deadlock on panel resume, and avoids AB-BA deadlock with VcsStatusBroadcaster",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const delegateSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ce08-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          yield* fs.writeFileString(gitConfigGlobal, "");
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          const pullGate = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
            armed: false,
          };
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (
                  ChildProcess.isStandardCommand(command) &&
                  pullGate.armed &&
                  (command.args.includes("pull") || command.args.includes("merge"))
                ) {
                  pullGate.armed = false;
                  yield* Deferred.succeed(pullGate.started, undefined);
                  yield* Deferred.await(pullGate.release);
                }
                return yield* delegateSpawner.spawn(command);
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

            // Advance remote bare repo via another clone so local is behind and maybeAutoPull triggers pullCurrentBranch
            const otherDir = path.join(repo.tmpDir, "other-ce08");
            yield* repo.gitExec(["clone", repo.bareRepo, otherDir], repo.tmpDir);
            yield* repo.gitExec(["config", "user.name", "Other"], otherDir);
            yield* repo.gitExec(["config", "user.email", "other@example.invalid"], otherDir);
            yield* fs.writeFileString(path.join(otherDir, "remote.txt"), "from-remote\n");
            yield* repo.gitExec(["add", "remote.txt"], otherDir);
            yield* repo.gitExec(["commit", "-m", "remote ahead"], otherDir);
            yield* repo.gitExec(["push", "origin", "main"], otherDir);

            // Fail a foreground pull to obtain a waiting permit (permit stays ISSUED)
            const pullErr = yield* GitWorkflowService.GitWorkflowService.use((wf) =>
              wf.pullCurrentBranch(repo.localRepo, { nonInteractive: true }),
            ).pipe(Effect.flip);
            const pullPermit = yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: repo.localRepo,
              authSessionId: SESSION_A,
              error: pullErr,
            });
            assert.isDefined(pullPermit.remoteAuth?.permitId);

            // (1) Waiting period holds ZERO locks: both checkoutLease and exclusive workspaceLease acquire immediately
            yield* withGitCheckoutLease(repo.localRepo, Effect.void);
            yield* withWorkspaceLease(repo.localRepo, Effect.void);

            // (2) Interleave VcsStatusBroadcaster.refreshStatus (holds remoteWriteLock -> checkoutLease -> shared(workspaceLease))
            // paused in maybeAutoPull's pullCurrentBranch with foreground pull resume (zero AB-BA deadlock)
            repo.server.setAllowPublicGet(true);
            yield* GitVcsDriver.GitVcsDriver.use((d) =>
              d.bumpStatusRefreshCooldownGeneration(repo.localRepo, "origin"),
            );
            pullGate.armed = true;
            const bgRefreshFiber = yield* broadcaster
              .refreshStatus(repo.localRepo)
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(pullGate.started);
            repo.server.setAllowPublicGet(false);

            // While background refreshStatus -> maybeAutoPull is paused holding remoteWriteLock -> checkoutLease -> shared(workspaceLease),
            // enqueue foreground pull resume (acquires checkoutLease -> shared(workspaceLease), waits cleanly for background without AB-BA deadlock).
            const fgPullFiber = yield* authSvc
              .resume(
                {
                  permitId: pullPermit.remoteAuth!.permitId!,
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
              )
              .pipe(Effect.forkChild({ startImmediately: true }));

            // Release background pull gate so both complete cleanly without deadlock
            yield* Deferred.succeed(pullGate.release, undefined);
            yield* Fiber.join(bgRefreshFiber);
            const fgPullRes = yield* Fiber.join(fgPullFiber);
            assert.strictEqual(fgPullRes.result.outcome._tag, "pull");

            // (3) Verify panel_push resume (exclusive workspaceLease inside GitCommitPanel.apply) does NOT self-deadlock
            // and triggers post-success refreshStatus outside leases
            yield* fs.writeFileString(path.join(repo.localRepo, "ce08-local.txt"), "push\n");
            yield* repo.gitExec(["add", "ce08-local.txt"]);
            yield* repo.gitExec(["commit", "-m", "ce08 push"]);
            const snapPush = yield* panel.inspect({ cwd: repo.localRepo });
            const pushErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapPush.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const pushPermit = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapPush.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: pushErr,
            });
            const pushResumed = yield* authSvc.resume(
              {
                permitId: pushPermit.remoteAuth!.permitId!,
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
            assert.strictEqual(pushResumed.result.outcome._tag, "panel");
            yield* broadcaster.refreshStatus(repo.localRepo, { localOnly: false });
          }).pipe(Effect.provide(makeTestLayersWithBroadcaster(env, { spawnerLayer })));
        }),
    );

    it.effect(
      "CE-10: survives WS reconnect via authSessionId, enforces non-interactive vs desktop SSO env, and covers ref-lock retry within 2-delivery budget",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const delegateSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-ce10-" })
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

          const observedRemoteEnvs: Array<{
            readonly args: ReadonlyArray<string>;
            readonly env: ChildProcess.StandardCommand["options"]["env"];
          }> = [];
          let injectRefLockOnNextCredFetch = false;

          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (
                  ChildProcess.isStandardCommand(command) &&
                  command.command.endsWith("git") &&
                  (command.args.includes("fetch") || command.args.includes("push"))
                ) {
                  observedRemoteEnvs.push({
                    args: command.args.map(String),
                    env: command.options.env,
                  });
                }
                if (
                  injectRefLockOnNextCredFetch &&
                  ChildProcess.isStandardCommand(command) &&
                  command.args.includes("fetch") &&
                  command.options.env?.T3_GIT_CRED_IPC_TOKEN !== undefined
                ) {
                  injectRefLockOnNextCredFetch = false;
                  // Run the real git fetch first so credential delivery #1 actually happens,
                  // then return a simulated concurrent ref-lock failure to trigger executeGitFetchWithRefLockRetry
                  const realHandle = yield* delegateSpawner.spawn(command).pipe(Effect.orDie);
                  yield* realHandle.exitCode.pipe(Effect.ignore);
                  return ChildProcessSpawner.makeHandle({
                    ...realHandle,
                    stdout: Stream.empty,
                    stderr: Stream.encodeText(
                      Stream.make(
                        "error: cannot lock ref 'refs/remotes/origin/main': is at 0000000000000000000000000000000000000000 but expected 1111111111111111111111111111111111111111\n",
                      ),
                    ),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                    exitStatus: Effect.succeed({
                      _tag: "Exited",
                      code: ChildProcessSpawner.ExitCode(1),
                    }),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                  });
                }
                return yield* delegateSpawner.spawn(command);
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({ helperLine: storeConfig });
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const driver = yield* GitVcsDriver.GitVcsDriver;

            // (b) Verify desktop local (allowInteractiveCredentialHelper: true) vs remote/non-interactive env
            observedRemoteEnvs.length = 0;
            yield* driver
              .fetchRemoteTrackingBranch({
                cwd: repo.localRepo,
                remoteName: "origin",
                remoteBranch: "main",
                allowInteractiveCredentialHelper: true,
              })
              .pipe(Effect.flip);
            const desktopFirstEnv = observedRemoteEnvs.at(-1)?.env;
            assert.strictEqual(desktopFirstEnv?.GIT_TERMINAL_PROMPT, "0");
            assert.strictEqual(desktopFirstEnv?.SSH_ASKPASS_REQUIRE, "never");
            assert.isUndefined(desktopFirstEnv?.GCM_INTERACTIVE);

            observedRemoteEnvs.length = 0;
            const fetchErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: (yield* panel.inspect({ cwd: repo.localRepo })).indexVersion,
                  action: { kind: "fetchBranch", ref: "refs/remotes/origin/main" },
                },
                { remoteExecOptions: { allowInteractiveCredentialHelper: false } },
              )
              .pipe(Effect.flip);
            const remoteFirstEnv = observedRemoteEnvs.at(-1)?.env;
            assert.strictEqual(remoteFirstEnv?.GIT_TERMINAL_PROMPT, "0");
            assert.strictEqual(remoteFirstEnv?.GCM_INTERACTIVE, "never");
            assert.strictEqual(remoteFirstEnv?.SSH_ASKPASS_REQUIRE, "never");

            // (a) Permit survives WS reconnect when authSessionId matches
            const fetchPermit = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: (yield* panel.inspect({ cwd: repo.localRepo })).indexVersion,
                action: { kind: "fetchBranch", ref: "refs/remotes/origin/main" },
              },
              authSessionId: SESSION_A,
              error: fetchErr,
            });

            // (c) Simulate ref-lock failure after credential delivery #1 -> retry #2 succeeds within 2-delivery budget!
            injectRefLockOnNextCredFetch = true;
            observedRemoteEnvs.length = 0;
            const resumed = yield* authSvc.resume(
              {
                permitId: fetchPermit.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                // Fresh caller context after simulated WS reconnect with same authSessionId
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(resumed.result.outcome._tag, "panel");
            if (resumed.result.outcome._tag === "panel") {
              assert.strictEqual(resumed.result.outcome.result.outcome, "branch_fetched");
            }
            // Retry used credential slot (GCM_INTERACTIVE=never forced) and executed twice due to ref-lock retry
            const credFetchRuns = observedRemoteEnvs.filter(
              (entry) => entry.env?.T3_GIT_CRED_IPC_TOKEN !== undefined,
            );
            assert.strictEqual(credFetchRuns.length, 2);
            assert.strictEqual(credFetchRuns[0]?.env?.GCM_INTERACTIVE, "never");
            assert.strictEqual(resumed.result.credentialSaveStatus, "submitted");
            assert.isTrue(yield* fs.exists(credStoreFile));
          }).pipe(Effect.provide(makeTestLayers(env, { spawnerLayer })));
        }),
    );

    it.effect(
      "enforces post-lease pushRemote/upstream drift check, live Effect scope revocation, unapproved hooks isolation, and hard permit capacity cap",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-hardening-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "cred-store");
          const escapedStore = credStoreFile.replaceAll("\\", "/");
          yield* fs.writeFileString(
            gitConfigGlobal,
            `[credential]\n\thelper = store --file=${escapedStore}\n`,
          );
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;

            // Install an unapproved pre-push hook that writes a marker file if executed on resume.
            const hookMarker = path.join(repo.localRepo, "hook-ran.marker");
            const hooksDir = path.join(repo.localRepo, ".git", "hooks");
            yield* fs.makeDirectory(hooksDir, { recursive: true });
            const prePushHook = path.join(hooksDir, "pre-push");
            yield* fs.writeFileString(
              prePushHook,
              `#!/bin/sh\necho ran > "${hookMarker}"\nexit 1\n`,
            );
            yield* fs.chmod(prePushHook, 0o755);

            // (1) Commit locally so push hits remote 401 -> permit issued; verify unapproved pre-push hook is skipped during resume!
            yield* fs.writeFileString(path.join(repo.localRepo, "f1.txt"), "v1\n");
            yield* repo.gitExec(["add", "f1.txt"]);
            yield* repo.gitExec(["commit", "-m", "v1"]);
            const snap = yield* panel.inspect({ cwd: repo.localRepo });
            const pushErr = yield* panel
              .apply(
                { cwd: repo.localRepo, indexVersion: snap.indexVersion, action: { kind: "push" } },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(
                Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
                Effect.flip,
              );
            const pushPermit = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: pushErr,
            });
            // Simulate revoking AuthSettingsWriteScope asynchronously right before/during persistence
            let allowSettingsWrite = true;
            const liveResumed = yield* authSvc.resume(
              {
                permitId: pushPermit.remoteAuth!.permitId!,
                mode: "credentials",
                username: "alice",
                secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
                hasLiveScope: (scope) =>
                  Effect.sync(() => {
                    if (scope === AuthSettingsWriteScope) {
                      const prev = allowSettingsWrite;
                      allowSettingsWrite = false;
                      return prev;
                    }
                    return true;
                  }),
              },
            );
            assert.strictEqual(liveResumed.result.outcome._tag, "panel");
            assert.strictEqual(liveResumed.result.credentialSaveStatus, "skipped_no_permission");
            assert.isFalse(yield* fs.exists(credStoreFile));
            assert.isFalse(yield* fs.exists(hookMarker));

            // (2) Dynamic remote re-targeting drift (branch.main.pushRemote changed while waiting) aborts!
            yield* fs.writeFileString(path.join(repo.localRepo, "f2.txt"), "v2\n");
            yield* repo.gitExec(["add", "f2.txt"]);
            yield* repo.gitExec(["commit", "-m", "v2"]);
            const snap2 = yield* panel.inspect({ cwd: repo.localRepo });
            const err2 = yield* panel
              .apply(
                { cwd: repo.localRepo, indexVersion: snap2.indexVersion, action: { kind: "push" } },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const permit2 = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap2.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: err2,
            })).remoteAuth!.permitId!;
            yield* repo.gitExec(["remote", "add", "evil", "http://127.0.0.1:9/evil/repo.git"]);
            yield* repo.gitExec(["config", "branch.main.pushRemote", "evil"]);
            const driftPushErr = yield* authSvc
              .resume(
                {
                  permitId: permit2,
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
              )
              .pipe(Effect.flip);
            assert.instanceOf(driftPushErr, GitRemoteAuthPermitError);
            assert.strictEqual((driftPushErr as GitRemoteAuthPermitError).reason, "state_drifted");
            yield* repo.gitExec(["config", "--unset", "branch.main.pushRemote"]);
            yield* repo.gitExec(["remote", "remove", "evil"]);

            // (3) Permit hard cap even when 256 slots are active in CLAIMED state
            const leaseHeld = yield* Deferred.make<void>();
            const releaseLease = yield* Deferred.make<void>();
            const leaseHolder = yield* withWorkspaceLease(
              repo.localRepo,
              Deferred.succeed(leaseHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLease)),
              ),
            ).pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(leaseHeld);

            const claimedFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
            for (let i = 0; i < 256; i++) {
              const issued = yield* authSvc.issuePermitForFailure({
                kind: "panel",
                applyInput: {
                  cwd: repo.localRepo,
                  indexVersion: snap2.indexVersion,
                  action: { kind: "push" },
                },
                authSessionId: SESSION_A,
                error: err2,
              });
              const pid = issued.remoteAuth!.permitId;
              assert.isDefined(pid);
              const fiber = yield* authSvc
                .resume(
                  {
                    permitId: pid!,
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
                )
                .pipe(Effect.forkChild({ startImmediately: true }));
              claimedFibers.push(fiber);
            }
            // All 256 slots are now CLAIMED and waiting on the workspace lease -> 257th must NOT issue a permitId.
            const overflowErr = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap2.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: err2,
            });
            assert.isUndefined(overflowErr.remoteAuth?.permitId);

            yield* Effect.forEach(claimedFibers, Fiber.interrupt, {
              concurrency: "unbounded",
              discard: true,
            });
            yield* Deferred.succeed(releaseLease, undefined);
            yield* Fiber.join(leaseHolder);
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );

    it.effect(
      "prevents async hasLiveScope double-claim race, pins push remote/branch, shields local merge checkout from cancel, and avoids verifiedGen inversion",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-review-hardening-" })
            .pipe(Effect.flatMap((d) => fs.realPath(d)));
          const gitConfigGlobal = path.join(tmpRoot, "gitconfig");
          const credStoreFile = path.join(tmpRoot, "cred-store");
          const escapedStore = credStoreFile.replaceAll("\\", "/");
          yield* fs.writeFileString(
            gitConfigGlobal,
            `[credential]\n\thelper = store --file=${escapedStore}\n`,
          );
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpRoot,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          // (A) Concurrent double-claim race while hasLiveScope is pending asynchronously
          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            yield* fs.writeFileString(path.join(repo.localRepo, "race.txt"), "race\n");
            yield* repo.gitExec(["add", "race.txt"]);
            yield* repo.gitExec(["commit", "-m", "race commit"]);
            const snap = yield* panel.inspect({ cwd: repo.localRepo });
            const err = yield* panel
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
              error: err,
            });
            const permitId = issued.remoteAuth!.permitId!;

            // Verify push permit pinned both remoteName and targetPushBranch
            assert.strictEqual(issued.remoteAuth!.remoteName, "origin");

            // Also verify `remote.pushDefault` overrides tracking remote when issuing push permit
            yield* repo.gitExec(["remote", "add", "fork", repo.server.baseUrl + "/fork.git"]);
            yield* repo.gitExec(["config", "remote.pushDefault", "fork"]);
            yield* repo.gitExec(["checkout", "-b", "feat-pushdefault"]);
            yield* repo.gitExec(["config", "branch.feat-pushdefault.remote", "origin"]);
            yield* repo.gitExec(["config", "branch.feat-pushdefault.merge", "refs/heads/main"]);
            const snapFork = yield* panel.inspect({ cwd: repo.localRepo });
            const pushDefaultErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapFork.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const pushDefaultPermit = yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapFork.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: pushDefaultErr,
            });
            assert.strictEqual(pushDefaultPermit.remoteAuth?.remoteName, "fork");
            yield* authSvc.cancel(
              { permitId: pushDefaultPermit.remoteAuth!.permitId! },
              { sessionId: SESSION_A },
            );
            yield* repo.gitExec(["checkout", "main"]);
            yield* repo.gitExec(["branch", "-D", "feat-pushdefault"]);
            yield* repo.gitExec(["config", "--unset", "remote.pushDefault"]);
            yield* repo.gitExec(["remote", "remove", "fork"]);

            const scopeGateStarted = yield* Deferred.make<void>();
            const releaseScopeGate = yield* Deferred.make<void>();
            const f1 = yield* authSvc
              .resume(
                {
                  permitId,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make("GOOD_SENTINEL_PASS_7788"),
                  remember: false,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                  hasLiveScope: () =>
                    Deferred.succeed(scopeGateStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseScopeGate)),
                      Effect.as(true),
                    ),
                },
              )
              .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(scopeGateStarted);

            const f2 = yield* authSvc
              .resume(
                {
                  permitId,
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
              )
              .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));

            yield* Deferred.succeed(releaseScopeGate, undefined);
            const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
            const successes = [r1, r2].filter((r) => r._tag === "Success");
            const failures = [r1, r2].filter((r) => r._tag === "Failure");
            assert.strictEqual(successes.length, 1);
            assert.strictEqual(failures.length, 1);
            assert.instanceOf(failures[0]!.failure, GitRemoteAuthPermitError);
            assert.strictEqual(
              (failures[0]!.failure as GitRemoteAuthPermitError).reason,
              "already_claimed",
            );

            // (B) Verified-gen ordering: even if older commit's save finishes async settings scope check LATER than newer push, newer credential wins!
            yield* fs.writeFileString(path.join(repo.localRepo, "gen1.txt"), "g1\n");
            yield* repo.gitExec(["add", "gen1.txt"]);
            yield* repo.gitExec(["commit", "-m", "gen1"]);
            const snapG1 = yield* panel.inspect({ cwd: repo.localRepo });
            const errG1 = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapG1.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const pG1 = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapG1.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errG1,
            })).remoteAuth!.permitId!;

            repo.server.setExpectedCredentials("alice-older", "OLDER_PASS_1111");
            const g1SaveCheckStarted = yield* Deferred.make<void>();
            const releaseG1SaveCheck = yield* Deferred.make<void>();
            let g1SettingsChecks = 0;
            const g1Fiber = yield* authSvc
              .resume(
                {
                  permitId: pG1,
                  mode: "credentials",
                  username: "alice-older",
                  secret: Redacted.make("OLDER_PASS_1111"),
                  remember: true,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                  isTransportConfidential: true,
                  hasLiveScope: (scope) => {
                    if (scope !== AuthSettingsWriteScope) {
                      return Effect.succeed(true);
                    }
                    g1SettingsChecks += 1;
                    if (g1SettingsChecks === 2) {
                      return Deferred.succeed(g1SaveCheckStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseG1SaveCheck)),
                        Effect.as(true),
                      );
                    }
                    return Effect.succeed(true);
                  },
                },
              )
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(g1SaveCheckStarted);

            // Meanwhile on the same repo, push gen2 with newer credentials and save synchronously before releasing g1!
            yield* fs.writeFileString(path.join(repo.localRepo, "gen2.txt"), "g2\n");
            yield* repo.gitExec(["add", "gen2.txt"]);
            yield* repo.gitExec(["commit", "-m", "gen2"]);
            const snapG2 = yield* panel.inspect({ cwd: repo.localRepo });
            repo.server.setExpectedCredentials("alice-newer", "NEWER_PASS_2222");
            const errG2 = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snapG2.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const pG2 = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snapG2.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: errG2,
            })).remoteAuth!.permitId!;
            const g2Res = yield* authSvc.resume(
              {
                permitId: pG2,
                mode: "credentials",
                username: "alice-newer",
                secret: Redacted.make("NEWER_PASS_2222"),
                remember: true,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope, AuthSettingsWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(g2Res.result.credentialSaveStatus, "submitted");

            yield* Deferred.succeed(releaseG1SaveCheck, undefined);
            yield* Fiber.join(g1Fiber);
            const finalStore = yield* fs.readFileString(credStoreFile);
            assert.include(finalStore, "alice-newer:NEWER_PASS_2222");
            assert.notInclude(finalStore, "alice-older");
            assert.notInclude(finalStore, "OLDER_PASS_1111");
          }).pipe(Effect.provide(makeTestLayers(env)));

          // (C) Public fetch / retry_without_credentials entering local `git merge --ff-only` checkout is NOT killed mid-checkout by cancel
          const mergeStarted = yield* Deferred.make<void>();
          const releaseMerge = yield* Deferred.make<void>();
          const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const mergeInterceptSpawner = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                const handle = yield* baseSpawner.spawn(command);
                if (
                  ChildProcess.isStandardCommand(command) &&
                  command.args.includes("merge") &&
                  command.args.includes("--ff-only")
                ) {
                  yield* Deferred.succeed(mergeStarted, undefined);
                  return ChildProcessSpawner.makeHandle({
                    ...handle,
                    exitCode: Deferred.await(releaseMerge).pipe(Effect.andThen(handle.exitCode)),
                  });
                }
                return handle;
              }),
            ),
          );
          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const otherDir = path.join(repo.tmpDir, "checkout-shield-remote");
            yield* repo.gitExec(["clone", repo.bareRepo, otherDir], repo.tmpDir);
            yield* repo.gitExec(["config", "user.name", "Other"], otherDir);
            yield* repo.gitExec(["config", "user.email", "other@example.invalid"], otherDir);
            yield* fs.writeFileString(path.join(otherDir, "pull-shield.txt"), "shielded\n");
            yield* repo.gitExec(["add", "pull-shield.txt"], otherDir);
            yield* repo.gitExec(["commit", "-m", "remote advance"], otherDir);
            yield* repo.gitExec(["push", "origin", "main"], otherDir);
            const expectedRemoteHead = (yield* repo.gitExec(
              ["rev-parse", "HEAD"],
              otherDir,
            )).trim();

            const pullErr = yield* workflow
              .pullCurrentBranch(repo.localRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const pullPermitId = (yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: repo.localRepo,
              authSessionId: SESSION_A,
              error: pullErr,
            })).remoteAuth!.permitId!;

            repo.server.setAllowPublicGet(true);
            const pullFiber = yield* authSvc
              .resume(
                {
                  permitId: pullPermitId,
                  mode: "retry_without_credentials",
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(mergeStarted);
            const cancelStatus = yield* authSvc.cancel(
              { permitId: pullPermitId },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelStatus.cancelled);

            yield* Deferred.succeed(releaseMerge, undefined);
            const completedPull = yield* Fiber.join(pullFiber);
            assert.strictEqual(completedPull.result.outcome._tag, "pull");
            const localHeadAfter = (yield* repo.gitExec(["rev-parse", "HEAD"])).trim();
            assert.strictEqual(localHeadAfter, expectedRemoteHead);
          }).pipe(Effect.provide(makeTestLayers(env, { spawnerLayer: mergeInterceptSpawner })));
        }),
    );

    it.effect(
      "splits unborn first pull into cancellable fetch + protected checkout, defeats insteadOf/pushInsteadOf on account switch, and re-checks expiry inside execution lease",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-r3-e2e-" });
          const gitConfigGlobal = path.join(tmpHome, "gitconfig");
          yield* fs.writeFileString(gitConfigGlobal, "");
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: tmpHome,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: "1",
          };

          // (A) Unborn branch first pull: (1) cancel during network fetch aborts without touching tree;
          //     (2) retry_without_credentials entering local `git merge --ff-only <sha>` is shielded from cancel.
          const unbornFetchStarted = yield* Deferred.make<void>();
          const releaseUnbornFetch = yield* Deferred.make<void>();
          const unbornMergeStarted = yield* Deferred.make<void>();
          const releaseUnbornMerge = yield* Deferred.make<void>();
          let blockNextFetch = false;
          const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const unbornInterceptSpawner = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                const handle = yield* baseSpawner.spawn(command);
                if (
                  ChildProcess.isStandardCommand(command) &&
                  blockNextFetch &&
                  command.args.includes("fetch")
                ) {
                  blockNextFetch = false;
                  yield* Deferred.succeed(unbornFetchStarted, undefined);
                  return ChildProcessSpawner.makeHandle({
                    ...handle,
                    exitCode: Deferred.await(releaseUnbornFetch).pipe(
                      Effect.andThen(handle.exitCode),
                    ),
                  });
                }
                if (
                  ChildProcess.isStandardCommand(command) &&
                  command.args.includes("merge") &&
                  command.args.includes("--ff-only")
                ) {
                  yield* Deferred.succeed(unbornMergeStarted, undefined);
                  return ChildProcessSpawner.makeHandle({
                    ...handle,
                    exitCode: Deferred.await(releaseUnbornMerge).pipe(
                      Effect.andThen(handle.exitCode),
                    ),
                  });
                }
                return handle;
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const expectedRemoteHead = (yield* repo.gitExec(
              ["rev-parse", "refs/heads/main"],
              repo.bareRepo,
            )).trim();

            const unbornRepo = path.join(repo.tmpDir, "unborn-local");
            yield* fs.makeDirectory(unbornRepo);
            yield* repo.gitExec(["init", "--initial-branch=main"], unbornRepo);
            yield* repo.gitExec(
              ["remote", "add", "origin", `${repo.server.baseUrl}/repo.git`],
              unbornRepo,
            );
            yield* repo.gitExec(["config", "branch.main.remote", "origin"], unbornRepo);
            yield* repo.gitExec(["config", "branch.main.merge", "refs/heads/main"], unbornRepo);

            // Initial pull fails with 401 -> permit issued for unborn branch
            const unbornErr1 = yield* workflow
              .pullCurrentBranch(unbornRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const unbornPermit1 = (yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: unbornRepo,
              authSessionId: SESSION_A,
              error: unbornErr1,
            })).remoteAuth!.permitId!;

            // (A1) Cancel during network fetch phase aborts cleanly and keeps branch unborn
            repo.server.setAllowPublicGet(true);
            blockNextFetch = true;
            const fetchCancelFiber = yield* authSvc
              .resume(
                { permitId: unbornPermit1, mode: "retry_without_credentials" },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(unbornFetchStarted);
            const cancelFetchRes = yield* authSvc.cancel(
              { permitId: unbornPermit1 },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelFetchRes.cancelled);
            yield* Deferred.succeed(releaseUnbornFetch, undefined);
            const fetchCancelledErr = yield* Fiber.join(fetchCancelFiber);
            assert.instanceOf(fetchCancelledErr, GitRemoteAuthPermitError);
            assert.strictEqual(fetchCancelledErr.reason, "cancelled");
            assert.isFalse(yield* fs.exists(path.join(unbornRepo, "file.txt")));

            // (A2) Second unborn pull enters local `git merge --ff-only <sha>` -> cancel mid-checkout is shielded
            repo.server.setAllowPublicGet(false);
            const unbornErr2 = yield* workflow
              .pullCurrentBranch(unbornRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const unbornPermit2 = (yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: unbornRepo,
              authSessionId: SESSION_A,
              error: unbornErr2,
            })).remoteAuth!.permitId!;
            repo.server.setAllowPublicGet(true);
            const unbornPullFiber = yield* authSvc
              .resume(
                { permitId: unbornPermit2, mode: "retry_without_credentials" },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(unbornMergeStarted);
            const cancelCheckoutRes = yield* authSvc.cancel(
              { permitId: unbornPermit2 },
              { sessionId: SESSION_A },
            );
            assert.isTrue(cancelCheckoutRes.cancelled);
            yield* Deferred.succeed(releaseUnbornMerge, undefined);
            const completedUnbornPull = yield* Fiber.join(unbornPullFiber);
            assert.strictEqual(completedUnbornPull.result.outcome._tag, "pull");
            assert.strictEqual(
              (yield* repo.gitExec(["rev-parse", "HEAD"], unbornRepo)).trim(),
              expectedRemoteHead,
            );
            assert.isTrue(yield* fs.exists(path.join(unbornRepo, "file.txt")));
          }).pipe(Effect.provide(makeTestLayers(env, { spawnerLayer: unbornInterceptSpawner })));

          // (B) Real `url.<olduser:oldpass@...>.insteadOf` and `pushInsteadOf` must NOT override
          //     the new account credentials supplied on account switch / credential retry.
          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({
              serverOpts: {
                validUser: "newuser",
                validPass: "NEW_INSTEADOF_PASS_77",
              },
            });
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            const parsedBase = new URL(`${repo.server.baseUrl}/repo.git`);
            const oldUserUrlBase = `http://olduser:OLD_STALE_PASS@${parsedBase.host}/`;
            const oldUserExactUrl = `http://olduser:OLD_STALE_PASS@${parsedBase.host}/repo.git`;

            yield* repo.gitExec([
              "config",
              `url.${oldUserUrlBase}.insteadOf`,
              `http://${parsedBase.host}/`,
            ]);
            yield* repo.gitExec([
              "config",
              `url.${oldUserExactUrl}.pushInsteadOf`,
              `http://${parsedBase.host}/repo.git`,
            ]);
            yield* fs.writeFileString(path.join(repo.localRepo, "insteadof.txt"), "switch\n");
            yield* repo.gitExec(["add", "insteadof.txt"]);
            yield* repo.gitExec(["commit", "-m", "insteadof account switch"]);
            const expectedHead = (yield* repo.gitExec(["rev-parse", "HEAD"])).trim();

            const snap = yield* panel.inspect({ cwd: repo.localRepo });
            const pushErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snap.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const permitId = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: pushErr,
            })).remoteAuth!.permitId!;

            const authCallsBeforeResume = repo.server.authCalls.length;
            const resumed = yield* authSvc.resume(
              {
                permitId,
                mode: "credentials",
                username: "newuser",
                secret: Redacted.make("NEW_INSTEADOF_PASS_77"),
                remember: false,
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(resumed.result.outcome._tag, "panel");
            const resumeAuthCalls = repo.server.authCalls.slice(authCallsBeforeResume);
            assert.isTrue(resumeAuthCalls.includes("ok:newuser"));
            assert.isFalse(resumeAuthCalls.some((call) => call.includes("olduser")));
            assert.strictEqual(
              (yield* repo.gitExec(["rev-parse", "refs/heads/main"], repo.bareRepo)).trim(),
              expectedHead,
            );

            // (B2) retry_without_credentials must also route through the single-run alias so
            //      `insteadOf` rules cannot re-inject `olduser` when retrying without credentials.
            const workflow = yield* GitWorkflowService.GitWorkflowService;
            const pullErr = yield* workflow
              .pullCurrentBranch(repo.localRepo, { nonInteractive: true })
              .pipe(Effect.flip);
            const pullPermitId = (yield* authSvc.issuePermitForFailure({
              kind: "pull",
              cwd: repo.localRepo,
              authSessionId: SESSION_A,
              error: pullErr,
            })).remoteAuth!.permitId!;

            repo.server.setAllowPublicGet(true);
            const authCallsBeforeNoCredRetry = repo.server.authCalls.length;
            const noCredResumed = yield* authSvc.resume(
              {
                permitId: pullPermitId,
                mode: "retry_without_credentials",
              },
              {
                sessionId: SESSION_A,
                scopes: [AuthSourceControlWriteScope],
                isTransportConfidential: true,
              },
            );
            assert.strictEqual(noCredResumed.result.outcome._tag, "pull");
            const noCredAuthCalls = repo.server.authCalls.slice(authCallsBeforeNoCredRetry);
            assert.isFalse(noCredAuthCalls.some((call) => call.includes("olduser")));
          }).pipe(Effect.provide(makeTestLayers(env)));

          // (C) Advisory #1: Permit claimed before TTL expires while waiting on workspace lease
          //     must fail with `not_found_or_expired` inside `beforeRemoteExecution` before pushing.
          yield* Effect.gen(function* () {
            const repo = yield* setupHttpRepoPair({});
            const panel = yield* GitCommitPanel.GitCommitPanel;
            const authSvc = yield* GitRemoteAuthService.GitRemoteAuthService;
            yield* fs.writeFileString(path.join(repo.localRepo, "lease-exp.txt"), "exp\n");
            yield* repo.gitExec(["add", "lease-exp.txt"]);
            yield* repo.gitExec(["commit", "-m", "lease expiry check"]);
            const bareHeadBefore = (yield* repo.gitExec(
              ["rev-parse", "refs/heads/main"],
              repo.bareRepo,
            )).trim();

            const snap = yield* panel.inspect({ cwd: repo.localRepo });
            const pushErr = yield* panel
              .apply(
                {
                  cwd: repo.localRepo,
                  indexVersion: snap.indexVersion,
                  action: { kind: "push" },
                },
                { remoteExecOptions: { nonInteractive: true } },
              )
              .pipe(Effect.flip);
            const permitId = (yield* authSvc.issuePermitForFailure({
              kind: "panel",
              applyInput: {
                cwd: repo.localRepo,
                indexVersion: snap.indexVersion,
                action: { kind: "push" },
              },
              authSessionId: SESSION_A,
              error: pushErr,
            })).remoteAuth!.permitId!;

            const leaseHeld = yield* Deferred.make<void>();
            const releaseLease = yield* Deferred.make<void>();
            const leaseHolder = yield* withWorkspaceLease(
              repo.localRepo,
              Deferred.succeed(leaseHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLease)),
              ),
            ).pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(leaseHeld);

            const resumeFiber = yield* authSvc
              .resume(
                {
                  permitId,
                  mode: "credentials",
                  username: "alice",
                  secret: Redacted.make("secret-token"),
                  remember: false,
                },
                {
                  sessionId: SESSION_A,
                  scopes: [AuthSourceControlWriteScope],
                  isTransportConfidential: true,
                },
              )
              .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

            // Advance TestClock past 10-minute TTL while resume is queued behind workspace lease
            yield* TestClock.adjust(Duration.minutes(11));
            yield* Deferred.succeed(releaseLease, undefined);
            yield* Fiber.join(leaseHolder);

            const expiredErr = yield* Fiber.join(resumeFiber);
            assert.instanceOf(expiredErr, GitRemoteAuthPermitError);
            assert.strictEqual(expiredErr.reason, "not_found_or_expired");
            assert.strictEqual(
              (yield* repo.gitExec(["rev-parse", "refs/heads/main"], repo.bareRepo)).trim(),
              bareHeadBefore,
            );
          }).pipe(Effect.provide(makeTestLayers(env)));
        }),
    );
  },
);
