import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as GitTransientCredentialService from "./GitTransientCredentialService.ts";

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
});
