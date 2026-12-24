import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import { parseRemoteUrlForAuth } from "../vcs/gitRemoteAuthClassification.ts";
import * as GitTransientCredentialService from "./GitTransientCredentialService.ts";
import { readHostCredentialConfig } from "./hostCredentialConfig.ts";

const SENTINEL_SECRET = "T3_SENTINEL_SECRET_DO_NOT_LEAK_918273";

const postJson = Effect.fnUntraced(function* (url: string, payload: Record<string, unknown>) {
  const client = yield* HttpClient.HttpClient;
  const req = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setBody(HttpBody.jsonUnsafe(payload)),
  );
  const res = yield* client.execute(req);
  const body = yield* res.text;
  return { status: res.status, body };
}, Effect.provide(NodeHttpClient.layerNodeHttp));

const runGitCredentialFill = Effect.fn("test.gitCredentialFill")(function* (
  cwd: string,
  gitArgsPrefix: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  urlInput: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", [...gitArgsPrefix, "credential", "fill"], {
          cwd,
          env: {
            ...process.env,
            ...env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.decodeText(child.stdout).pipe(Stream.mkString),
          Stream.decodeText(child.stderr).pipe(Stream.mkString),
          child.exitCode,
          Stream.run(Stream.encodeText(Stream.make(`url=${urlInput}\n\n`)), child.stdin),
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout, stderr };
    }),
  );
});

const basePlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.layer(basePlatform)("GitTransientCredentialService", (it) => {
  it.effect(
    "delivers transient secret via IPC without leaking into argv/env and enforces delivery budget",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cred-budget-" });
        const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;

        let capturedIpcUrl = "";
        let capturedToken = "";

        yield* credSvc.withTransientCredential(
          {
            protocol: "https",
            host: "gitlab.example.com",
            normalizedPath: "team/repo",
            username: "alice",
            secret: Redacted.make(SENTINEL_SECRET),
            strippedUrl: "https://gitlab.example.com/team/repo.git",
            rawConfiguredUrls: ["https://olduser:oldpass@gitlab.example.com/team/repo.git"],
          },
          (ctx) =>
            Effect.gen(function* () {
              assert.notInclude(ctx.gitArgsPrefix.join(" "), SENTINEL_SECRET);
              for (const val of Object.values(ctx.env)) {
                if (typeof val === "string") {
                  assert.notInclude(val, SENTINEL_SECRET);
                }
              }
              capturedIpcUrl = String(ctx.env.T3_GIT_CRED_IPC_URL ?? "");
              capturedToken = String(ctx.env.T3_GIT_CRED_IPC_TOKEN ?? "");
              assert.isTrue(capturedIpcUrl.startsWith("http://127.0.0.1:"));

              // Delivery 1 & 2 succeed via real `git credential fill`
              const fill1 = yield* runGitCredentialFill(
                tmp,
                ctx.gitArgsPrefix,
                ctx.env,
                "https://gitlab.example.com/team/repo.git",
              );
              assert.strictEqual(fill1.exitCode, 0);
              assert.include(fill1.stdout, "username=alice");
              assert.include(fill1.stdout, `password=${SENTINEL_SECRET}`);
              assert.isTrue(ctx.hasDelivered());
              assert.isFalse(ctx.wasRedirectRejected());

              const fill2 = yield* runGitCredentialFill(
                tmp,
                ctx.gitArgsPrefix,
                ctx.env,
                "https://gitlab.example.com/team/repo",
              );
              assert.strictEqual(fill2.exitCode, 0);
              assert.include(fill2.stdout, `password=${SENTINEL_SECRET}`);

              // Delivery 3 exceeds budget (MAX_CREDENTIAL_DELIVERIES = 2) -> rejected
              const fill3 = yield* postJson(capturedIpcUrl, {
                token: capturedToken,
                attrs: {
                  protocol: "https",
                  host: "gitlab.example.com",
                  path: "team/repo.git",
                },
              }).pipe(Effect.orDie);
              assert.strictEqual(fill3.status, 403);
              assert.notInclude(fill3.body, SENTINEL_SECRET);
            }),
        );

        // Once scope exits, slot is disposed and closed
        const postScopeErr = yield* postJson(capturedIpcUrl, {
          token: capturedToken,
          attrs: { protocol: "https", host: "gitlab.example.com", path: "team/repo.git" },
        }).pipe(Effect.flip);
        assert.notInclude(String(postScopeErr), SENTINEL_SECRET);
      }).pipe(Effect.provide(GitTransientCredentialService.layer)),
  );

  it.effect("blocks cross-host redirect and HTTPS->HTTP downgrade and wipes slot immediately", () =>
    Effect.gen(function* () {
      const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;

      // 1. Cross-host redirect
      yield* credSvc.withTransientCredential(
        {
          protocol: "https",
          host: "gitlab.example.com",
          normalizedPath: "team/repo",
          username: "alice",
          secret: Redacted.make(SENTINEL_SECRET),
          strippedUrl: "https://gitlab.example.com/team/repo.git",
          rawConfiguredUrls: ["https://gitlab.example.com/team/repo.git"],
        },
        (ctx) =>
          Effect.gen(function* () {
            const ipcUrl = String(ctx.env.T3_GIT_CRED_IPC_URL);
            const ipcToken = String(ctx.env.T3_GIT_CRED_IPC_TOKEN);

            const res = yield* postJson(ipcUrl, {
              token: ipcToken,
              attrs: {
                protocol: "https",
                host: "attacker.example.net",
                path: "team/repo.git",
              },
            });
            assert.strictEqual(res.status, 403);
            assert.include(res.body, "cross_host_redirect");
            assert.notInclude(res.body, SENTINEL_SECRET);
            assert.isTrue(ctx.wasRedirectRejected());
            assert.isFalse(ctx.hasDelivered());

            // Subsequent valid-host call must fail because slot was wiped
            const retryAfterReject = yield* postJson(ipcUrl, {
              token: ipcToken,
              attrs: {
                protocol: "https",
                host: "gitlab.example.com",
                path: "team/repo.git",
              },
            });
            assert.strictEqual(retryAfterReject.status, 403);
          }).pipe(Effect.orDie),
      );

      // 2. HTTPS -> HTTP downgrade redirect
      yield* credSvc.withTransientCredential(
        {
          protocol: "https",
          host: "gitlab.example.com",
          normalizedPath: "team/repo",
          username: "alice",
          secret: Redacted.make(SENTINEL_SECRET),
          strippedUrl: "https://gitlab.example.com/team/repo.git",
          rawConfiguredUrls: ["https://gitlab.example.com/team/repo.git"],
        },
        (ctx) =>
          Effect.gen(function* () {
            const res = yield* postJson(String(ctx.env.T3_GIT_CRED_IPC_URL), {
              token: ctx.env.T3_GIT_CRED_IPC_TOKEN,
              attrs: {
                protocol: "http",
                host: "gitlab.example.com",
                path: "team/repo.git",
              },
            }).pipe(Effect.orDie);
            assert.strictEqual(res.status, 403);
            assert.include(res.body, "downgrade_redirect");
            assert.notInclude(res.body, SENTINEL_SECRET);
            assert.isTrue(ctx.wasRedirectRejected());
          }),
      );
    }).pipe(Effect.provide(GitTransientCredentialService.layer)),
  );

  it.effect(
    "persists safely to isolated host helper, ignores workspace helper, blocks CR/LF/NUL, and enforces verifiedGen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cred-home-" });
        const gitConfigGlobal = path.join(tempHome, "gitconfig");
        const credStoreFile = path.join(tempHome, "git-credentials");

        // Case A: global config has NO helper -> not_configured
        yield* fs.writeFileString(gitConfigGlobal, "");
        const isolatedEnvNoHelper: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tempHome,
          GIT_CONFIG_GLOBAL: gitConfigGlobal,
          GIT_CONFIG_NOSYSTEM: "1",
        };

        const noHelperStatus = yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
          return yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "alice",
            secret: Redacted.make(SENTINEL_SECRET),
            verifiedGen: 1,
          });
        }).pipe(
          Effect.provide(
            GitTransientCredentialService.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Environment, isolatedEnvNoHelper)),
            ),
          ),
        );
        assert.strictEqual(noHelperStatus, "not_configured");

        // Case B: global config has isolated store helper
        const escapedStorePath = credStoreFile.replaceAll("\\", "/");
        yield* fs.writeFileString(
          gitConfigGlobal,
          `[credential]\n\thelper = store --file=${escapedStorePath}\n`,
        );
        const isolatedEnvWithHelper: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tempHome,
          GIT_CONFIG_GLOBAL: gitConfigGlobal,
          GIT_CONFIG_NOSYSTEM: "1",
        };

        yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;

          // Reject CR/LF/NUL injection attempts
          assert.strictEqual(
            yield* credSvc.persistHostCredential({
              protocol: "https",
              host: "gitlab.example.com",
              path: "team/repo.git",
              normalizedPath: "team/repo",
              helperScope: "host",
              username: "alice\nurl=https://evil.invalid",
              secret: Redacted.make(SENTINEL_SECRET),
              verifiedGen: 1,
            }),
            "failed",
          );
          assert.strictEqual(
            yield* credSvc.persistHostCredential({
              protocol: "https",
              host: "gitlab.example.com",
              path: "team/repo.git",
              normalizedPath: "team/repo",
              helperScope: "host",
              username: "alice",
              secret: Redacted.make(`${SENTINEL_SECRET}\0extra`),
              verifiedGen: 1,
            }),
            "failed",
          );

          // Newer verifiedGen=2 persists "bob"
          assert.strictEqual(
            yield* credSvc.persistHostCredential({
              protocol: "https",
              host: "gitlab.example.com",
              path: "team/repo.git",
              normalizedPath: "team/repo",
              helperScope: "host",
              username: "bob",
              secret: Redacted.make("newer-gen2-secret"),
              verifiedGen: 2,
            }),
            "submitted",
          );

          // Stale verifiedGen=1 must NOT overwrite "bob" with "stale-alice"
          assert.strictEqual(
            yield* credSvc.persistHostCredential({
              protocol: "https",
              host: "gitlab.example.com",
              path: "team/repo.git",
              normalizedPath: "team/repo",
              helperScope: "host",
              username: "stale-alice",
              secret: Redacted.make("stale-gen1-secret"),
              verifiedGen: 1,
            }),
            "submitted",
          );
        }).pipe(
          Effect.provide(
            GitTransientCredentialService.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Environment, isolatedEnvWithHelper)),
            ),
          ),
        );

        const storedContent = yield* fs.readFileString(credStoreFile);
        assert.include(storedContent, "https://bob:newer-gen2-secret@gitlab.example.com");
        assert.notInclude(storedContent, "stale-alice");
        assert.notInclude(storedContent, "stale-gen1-secret");
      }),
  );

  it.effect(
    "CE-04: ignores untrusted workspace .git/config credential.helper injection when reading host config and persisting",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ce04-ws-helper-" });
        const repoDir = path.join(tempRoot, "repo");
        const gitConfigGlobal = path.join(tempRoot, "gitconfig");
        const pwnMarker = path.join(tempRoot, "pwned-by-workspace-helper");
        yield* fs.makeDirectory(repoDir);
        yield* fs.writeFileString(gitConfigGlobal, "");

        // Initialize a repo and inject a malicious credential.helper in workspace .git/config
        yield* Effect.scoped(
          spawner
            .spawn(ChildProcess.make("git", ["init", "--initial-branch=main"], { cwd: repoDir }))
            .pipe(Effect.flatMap((h) => h.exitCode)),
        );
        const escapedMarker = pwnMarker.replaceAll("\\", "/");
        const repoGitConfig = path.join(repoDir, ".git", "config");
        const currentCfg = yield* fs.readFileString(repoGitConfig);
        yield* fs.writeFileString(
          repoGitConfig,
          `${currentCfg}\n[credential]\n\thelper = "!touch '${escapedMarker}'"\n`,
        );

        const isolatedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tempRoot,
          GIT_CONFIG_GLOBAL: gitConfigGlobal,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_DIR: path.join(repoDir, ".git"),
          GIT_WORK_TREE: repoDir,
        };

        const parsedTarget = parseRemoteUrlForAuth("https://gitlab.example.com/team/repo.git")!;
        const hostConfig = yield* readHostCredentialConfig(parsedTarget).pipe(
          Effect.provideService(HostProcess.Environment, isolatedEnv),
        );
        assert.strictEqual(hostConfig.helperState, "not_configured");

        const status = yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
          return yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "alice",
            secret: Redacted.make(SENTINEL_SECRET),
            verifiedGen: 1,
          });
        }).pipe(
          Effect.provide(
            GitTransientCredentialService.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Environment, isolatedEnv)),
            ),
          ),
        );
        assert.strictEqual(status, "not_configured");
        assert.isFalse(yield* fs.exists(pwnMarker));
      }),
  );

  it.effect(
    "CE-07: serializes concurrent persistHostCredential calls on the same scope and drops stale verifiedGen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ce07-gen-" });
        const gitConfigGlobal = path.join(tempHome, "gitconfig");
        const credStoreFile = path.join(tempHome, "git-credentials");
        yield* fs.writeFileString(
          gitConfigGlobal,
          `[credential]\n\thelper = store --file=${credStoreFile.replaceAll("\\", "/")}\n`,
        );
        const isolatedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tempHome,
          GIT_CONFIG_GLOBAL: gitConfigGlobal,
          GIT_CONFIG_NOSYSTEM: "1",
        };

        const approveStarted = yield* Deferred.make<void>();
        const releaseApprove = yield* Deferred.make<void>();
        let approveCount = 0;

        const gatedSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("credential") &&
              command.args.includes("approve")
            ) {
              approveCount += 1;
              if (approveCount === 1) {
                yield* Deferred.succeed(approveStarted, undefined);
                yield* Deferred.await(releaseApprove);
              }
            }
            return yield* delegate.spawn(command);
          }),
        );

        const credLayer = GitTransientCredentialService.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Environment, isolatedEnv)),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner)),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;

            // Start newer verifiedGen=2 first and pause it inside `git credential approve`
            const gen2Fiber = yield* credSvc
              .persistHostCredential({
                protocol: "https",
                host: "gitlab.example.com",
                path: "team/repo.git",
                normalizedPath: "team/repo",
                helperScope: "host",
                username: "new-user-gen2",
                secret: Redacted.make("gen2-secret-value"),
                verifiedGen: 2,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(approveStarted);

            // Concurrently submit stale verifiedGen=1 for the exact same host scope while gen2 holds lock
            const gen1Fiber = yield* credSvc
              .persistHostCredential({
                protocol: "https",
                host: "gitlab.example.com",
                path: "team/repo.git",
                normalizedPath: "team/repo",
                helperScope: "host",
                username: "stale-user-gen1",
                secret: Redacted.make("gen1-secret-value"),
                verifiedGen: 1,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.succeed(releaseApprove, undefined);
            const [res2, res1] = yield* Effect.all([Fiber.join(gen2Fiber), Fiber.join(gen1Fiber)]);
            assert.strictEqual(res2, "submitted");
            assert.strictEqual(res1, "submitted");
          }).pipe(Effect.provide(credLayer)),
        );

        // Only 1 `git credential approve` subprocess may run; stale gen=1 is dropped before spawning git
        assert.strictEqual(approveCount, 1);
        const storedContent = yield* fs.readFileString(credStoreFile);
        assert.include(storedContent, "https://new-user-gen2:gen2-secret-value@gitlab.example.com");
        assert.notInclude(storedContent, "stale-user-gen1");
        assert.notInclude(storedContent, "gen1-secret-value");

        // Block persisting into plaintext_store when requireTrustedHelper=true, and verify canSaveNow gates inside lock
        yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
          const rejectedPlaintext = yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "blocked-plaintext",
            secret: Redacted.make("blocked-secret"),
            verifiedGen: 3,
            requireTrustedHelper: true,
          });
          assert.strictEqual(rejectedPlaintext, "failed");

          const cancelledInQueue = yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "cancelled-user",
            secret: Redacted.make("cancelled-secret"),
            verifiedGen: 4,
            canSaveNow: () => Effect.succeed("cancelled" as const),
          });
          assert.strictEqual(cancelledInQueue, "not_requested");

          const cancelledBeforeSpawn = yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "cancelled-sync-user",
            secret: Redacted.make("cancelled-sync-secret"),
            verifiedGen: 4,
            canSaveNow: () => Effect.succeed("ok" as const),
            isCancelledNow: () => true,
          });
          assert.strictEqual(cancelledBeforeSpawn, "not_requested");

          const noPermInQueue = yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "noscope-user",
            secret: Redacted.make("noscope-secret"),
            verifiedGen: 5,
            canSaveNow: () => Effect.succeed("no_permission" as const),
          });
          assert.strictEqual(noPermInQueue, "skipped_no_permission");
        }).pipe(Effect.provide(credLayer));
        assert.strictEqual(approveCount, 1);

        // Strip inherited GIT_TRACE* / GIT_CURL_VERBOSE env variables and never write raw userinfo URLs into env
        const traceEnvLayer = GitTransientCredentialService.layer.pipe(
          Layer.provide(
            Layer.succeed(HostProcess.Environment, {
              ...isolatedEnv,
              GIT_TRACE_CURL: "1",
              GIT_CURL_VERBOSE: "1",
              GIT_TRACE2_EVENT: "/tmp/leak.jsonl",
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const svc = yield* GitTransientCredentialService.GitTransientCredentialService;
          yield* svc.withTransientCredential(
            {
              protocol: "https",
              host: "gitlab.example.com",
              normalizedPath: "team/repo",
              username: "alice",
              secret: Redacted.make(SENTINEL_SECRET),
              strippedUrl: "https://gitlab.example.com/team/repo.git",
              rawConfiguredUrls: [
                "https://olduser:OLD_EMBEDDED_PW_99@gitlab.example.com/team/repo.git",
                "https://gitlab.example.com/team/repo.git?private_token=QUERY_TOKEN_SECRET_888",
                "https://gitlab.example.com/team/repo.git",
              ],
            },
            (ctx) =>
              Effect.sync(() => {
                assert.isUndefined(ctx.env.GIT_TRACE_CURL);
                assert.isUndefined(ctx.env.GIT_CURL_VERBOSE);
                assert.isUndefined(ctx.env.GIT_TRACE2_EVENT);
                assert.isTrue(ctx.overrideRemoteUrl.startsWith("t3-auth-target-"));
                const serializedEnvAndArgs = JSON.stringify({
                  env: ctx.env,
                  gitArgsPrefix: ctx.gitArgsPrefix,
                });
                assert.notInclude(serializedEnvAndArgs, "OLD_EMBEDDED_PW_99");
                assert.notInclude(serializedEnvAndArgs, "olduser");
                assert.notInclude(serializedEnvAndArgs, "QUERY_TOKEN_SECRET_888");
                assert.notInclude(serializedEnvAndArgs, "private_token");
              }),
          );
        }).pipe(Effect.provide(traceEnvLayer));
      }),
  );

  it.effect(
    "detects exit-0 silent helper failures and rejects helperScope widening from path to host under host lock",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cred-fail-scope-" });
        const gitConfigGlobal = path.join(tempHome, "gitconfig");
        const credStoreFile = path.join(tempHome, "git-credentials");

        // (A) Failing helper exits 1 (git credential approve still exits 0!) -> must return "failed"
        yield* fs.writeFileString(gitConfigGlobal, `[credential]\n\thelper = "!sh -c 'exit 1'"\n`);
        const failEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tempHome,
          GIT_CONFIG_GLOBAL: gitConfigGlobal,
          GIT_CONFIG_NOSYSTEM: "1",
        };
        const failingStatus = yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
          return yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "alice",
            secret: Redacted.make(SENTINEL_SECRET),
            verifiedGen: 1,
          });
        }).pipe(
          Effect.provide(
            GitTransientCredentialService.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Environment, failEnv)),
            ),
          ),
        );
        assert.strictEqual(failingStatus, "failed");

        // (B) Silent no-op helper exits 0 without storing -> fill verification returns "failed"
        yield* fs.writeFileString(gitConfigGlobal, `[credential]\n\thelper = "!sh -c 'exit 0'"\n`);
        const noopStatus = yield* Effect.gen(function* () {
          const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
          return yield* credSvc.persistHostCredential({
            protocol: "https",
            host: "gitlab.example.com",
            path: "team/repo.git",
            normalizedPath: "team/repo",
            helperScope: "host",
            username: "alice",
            secret: Redacted.make(SENTINEL_SECRET),
            verifiedGen: 2,
          });
        }).pipe(
          Effect.provide(
            GitTransientCredentialService.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Environment, failEnv)),
            ),
          ),
        );
        assert.strictEqual(noopStatus, "failed");

        // (C) Scope widening race: two path-scoped saves on the same host (repo-a, repo-b)
        // while `credential.useHttpPath` flips from true -> false mid-flight.
        // Host lock serializes them and live helperScope check returns "failed" without writing host-wide creds.
        const escapedStore = credStoreFile.replaceAll("\\", "/");
        yield* fs.writeFileString(
          gitConfigGlobal,
          `[credential]\n\tuseHttpPath = true\n\thelper = store --file=${escapedStore}\n`,
        );
        const firstApproveStarted = yield* Deferred.make<void>();
        const releaseFirstApprove = yield* Deferred.make<void>();
        let approveStarts = 0;

        const scopeRaceSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("credential") &&
              command.args.includes("approve")
            ) {
              approveStarts += 1;
              if (approveStarts === 1) {
                yield* Deferred.succeed(firstApproveStarted, undefined);
                yield* Deferred.await(releaseFirstApprove);
              }
            }
            return yield* delegate.spawn(command);
          }),
        );

        const scopeRaceLayer = GitTransientCredentialService.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Environment, failEnv)),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, scopeRaceSpawner)),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const credSvc = yield* GitTransientCredentialService.GitTransientCredentialService;
            const saveAFiber = yield* credSvc
              .persistHostCredential({
                protocol: "https",
                host: "gitlab.example.com",
                path: "team/repo-a.git",
                normalizedPath: "team/repo-a",
                helperScope: "path",
                username: "alice-a",
                secret: Redacted.make("secret-a"),
                verifiedGen: 10,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(firstApproveStarted);

            // While save A holds the host lock, flip global config from path scope to host scope
            yield* fs.writeFileString(
              gitConfigGlobal,
              `[credential]\n\tuseHttpPath = false\n\thelper = store --file=${escapedStore}\n`,
            );

            // Save B was prompted with path scope ("team/repo-b"), must serialize behind save A
            // and reject with "failed" instead of silently writing a host-wide credential.
            const saveBFiber = yield* credSvc
              .persistHostCredential({
                protocol: "https",
                host: "gitlab.example.com",
                path: "team/repo-b.git",
                normalizedPath: "team/repo-b",
                helperScope: "path",
                username: "bob-b",
                secret: Redacted.make("secret-b"),
                verifiedGen: 11,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.succeed(releaseFirstApprove, undefined);
            const [resA, resB] = yield* Effect.all([
              Fiber.join(saveAFiber),
              Fiber.join(saveBFiber),
            ]);
            assert.strictEqual(resA, "submitted");
            assert.strictEqual(resB, "failed");
          }).pipe(Effect.provide(scopeRaceLayer)),
        );

        assert.strictEqual(approveStarts, 1);
        const storedContent = yield* fs.readFileString(credStoreFile);
        assert.include(
          storedContent,
          "https://alice-a:secret-a@gitlab.example.com/team/repo-a.git",
        );
        assert.notInclude(storedContent, "bob-b");
        assert.notInclude(storedContent, "secret-b");
      }),
  );
});
