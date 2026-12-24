import * as NodeOS from "node:os";

import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import type {
  GitRemoteAuthCredentialSaveStatus,
  GitRemoteAuthHelperScope,
  GitRemoteAuthHelperState,
  GitRemoteAuthTransport,
} from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import {
  containsControlCharacters,
  normalizeCredentialHost,
  normalizeCredentialPath,
  parseRemoteUrlForAuth,
} from "../vcs/gitRemoteAuthClassification.ts";
import {
  gitConfigEnv,
  unsetInheritedRepositoryEnv,
  unsetInheritedTraceEnv,
} from "../vcs/VcsProcess.ts";
import { readHostCredentialConfig } from "./hostCredentialConfig.ts";

const CREDENTIAL_HELPER_SCRIPT = `
import http from "node:http";

const op = process.argv[2];
if (op !== "get") process.exit(0);

const ipcUrl = process.env.T3_GIT_CRED_IPC_URL;
const ipcToken = process.env.T3_GIT_CRED_IPC_TOKEN;
if (!ipcUrl || !ipcToken) process.exit(1);

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
}
const attrs = {};
for (const line of Buffer.concat(chunks).toString("utf8").split(/\\r?\\n/)) {
  if (line === "") break;
  const idx = line.indexOf("=");
  if (idx > 0) attrs[line.slice(0, idx)] = line.slice(idx + 1);
}
const body = JSON.stringify({ token: ipcToken, attrs });
const res = await new Promise((resolve, reject) => {
  const req = http.request(ipcUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    timeout: 5000,
  }, (r) => {
    const out = [];
    r.on("data", (d) => out.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
    r.on("end", () => resolve({ statusCode: r.statusCode ?? 500, body: Buffer.concat(out).toString("utf8") }));
  });
  req.on("error", reject);
  req.on("timeout", () => req.destroy(new Error("IPC timeout")));
  req.end(body);
});
if (res.statusCode !== 200) process.exit(1);
const parsed = JSON.parse(res.body);
if (!parsed.ok || typeof parsed.username !== "string" || typeof parsed.password !== "string") process.exit(1);
if (/[\\r\\n\\0]/.test(parsed.username) || /[\\r\\n\\0]/.test(parsed.password)) process.exit(1);
process.stdout.write("username=" + parsed.username + "\\npassword=" + parsed.password + "\\n\\n");
`;

const MAX_CREDENTIAL_DELIVERIES = 2;
const CREDENTIAL_APPROVE_TIMEOUT_MS = 10_000;
const MAX_IPC_BODY_BYTES = 16_384;

export interface StrippedRemoteOverrideContext {
  readonly overrideRemoteUrl: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface TransientCredentialExecutionContext {
  readonly gitArgsPrefix: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly overrideRemoteUrl: string;
  readonly hasDelivered: () => boolean;
  readonly wasRedirectRejected: () => boolean;
  readonly disposeNow: () => void;
}

export interface WithTransientCredentialInput {
  readonly protocol: Extract<GitRemoteAuthTransport, "http" | "https">;
  readonly host: string;
  readonly normalizedPath: string;
  readonly username: string;
  readonly secret: Redacted.Redacted<string>;
  readonly strippedUrl: string;
  readonly rawConfiguredUrls: ReadonlyArray<string>;
}

export interface PersistHostCredentialInput {
  readonly protocol: Extract<GitRemoteAuthTransport, "http" | "https">;
  readonly host: string;
  readonly path: string;
  readonly normalizedPath: string;
  readonly helperScope: GitRemoteAuthHelperScope;
  readonly username: string;
  readonly secret: Redacted.Redacted<string>;
  readonly verifiedGen: number;
  readonly requireTrustedHelper?: boolean;
  readonly expectedHelperState?: GitRemoteAuthHelperState;
  readonly canSaveNow?: () => Effect.Effect<"ok" | "cancelled" | "no_permission">;
  readonly isCancelledNow?: () => boolean;
}

const APPROVE_ERROR_STDERR_PATTERN =
  /(?:^|\n)\s*(?:fatal|error):|is not a git command|command not found|permission denied|access denied|rejected|failed|cannot\b/i;

function parseCredentialFillAttrs(stdout: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") break;
    const eqIndex = line.indexOf("=");
    if (eqIndex > 0) {
      attrs[line.slice(0, eqIndex)] = line.slice(eqIndex + 1);
    }
  }
  return attrs;
}

function isHelperTrustDowngraded(
  expected: GitRemoteAuthHelperState | undefined,
  actual: GitRemoteAuthHelperState,
  requireTrustedHelper: boolean | undefined,
): boolean {
  if (requireTrustedHelper === true && actual !== "trusted_available") {
    return true;
  }
  if (expected === "trusted_available" && actual !== "trusted_available") {
    return true;
  }
  if (expected === "cache_only" && actual === "plaintext_store") {
    return true;
  }
  return false;
}

function quoteShSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < expectedBuf.length; i += 1) {
    diff |= expectedBuf[i]! ^ actualBuf[i]!;
  }
  return diff === 0;
}

const UnknownJsonSchema = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJsonSchema);

function parseIpcJsonBody(
  rawText: string,
): { token?: unknown; attrs?: Record<string, unknown> } | null {
  const decoded = decodeUnknownJson(rawText);
  if (Option.isNone(decoded) || typeof decoded.value !== "object" || decoded.value === null) {
    return null;
  }
  return decoded.value as { token?: unknown; attrs?: Record<string, unknown> };
}

function encodeHttpJsonResponse(statusCode: number, payload: Record<string, unknown>): Uint8Array {
  const body = JSON.stringify(payload);
  const bodyBytes = Buffer.byteLength(body, "utf8");
  const statusText =
    statusCode === 200
      ? "OK"
      : statusCode === 400
        ? "Bad Request"
        : statusCode === 413
          ? "Payload Too Large"
          : "Forbidden";
  return Buffer.from(
    `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes}\r\nConnection: close\r\n\r\n${body}`,
    "utf8",
  );
}

export class GitTransientCredentialService extends Context.Service<
  GitTransientCredentialService,
  {
    readonly createStrippedRemoteOverride: (strippedUrl: string) => StrippedRemoteOverrideContext;
    readonly withTransientCredential: <A, E, R>(
      input: WithTransientCredentialInput,
      use: (ctx: TransientCredentialExecutionContext) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly persistHostCredential: (
      input: PersistHostCredentialInput,
    ) => Effect.Effect<GitRemoteAuthCredentialSaveStatus, never>;
  }
>()("t3/git/GitTransientCredentialService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;

  const scopeLocks = new Map<string, Semaphore.Semaphore>();
  const latestVerifiedGenByScope = new Map<string, number>();

  const getScopeLock = (scopeKey: string): Semaphore.Semaphore => {
    let lock = scopeLocks.get(scopeKey);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      scopeLocks.set(scopeKey, lock);
    }
    return lock;
  };

  const buildStrippedRemoteAliasOverride = (
    strippedUrl: string,
  ): {
    readonly overrideRemoteUrl: string;
    readonly urlRewriteEnv: NodeJS.ProcessEnv;
  } => {
    // Git applies `insteadOf`/`pushInsteadOf` only once per URL. Routing through a
    // per-run alias mapped to `strippedUrl` prevents user-configured `insteadOf` rules
    // from re-injecting old userinfo and keeps raw configured URLs (including query tokens)
    // out of child process environment variables.
    const overrideRemoteUrl = `t3-auth-target-${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex")}:`;
    const urlRewriteEnv: NodeJS.ProcessEnv = {};
    const mergedForRewrite = { ...hostEnv };
    Object.assign(
      urlRewriteEnv,
      gitConfigEnv(
        mergedForRewrite,
        `url.${strippedUrl}.insteadOf`,
        overrideRemoteUrl,
        hostPlatform,
      ),
    );
    Object.assign(
      urlRewriteEnv,
      gitConfigEnv(
        { ...mergedForRewrite, ...urlRewriteEnv },
        `url.${strippedUrl}.pushInsteadOf`,
        overrideRemoteUrl,
        hostPlatform,
      ),
    );
    return { overrideRemoteUrl, urlRewriteEnv };
  };

  const createStrippedRemoteOverride: GitTransientCredentialService["Service"]["createStrippedRemoteOverride"] =
    (strippedUrl) => {
      const { overrideRemoteUrl, urlRewriteEnv } = buildStrippedRemoteAliasOverride(strippedUrl);
      return {
        overrideRemoteUrl,
        env: {
          ...unsetInheritedTraceEnv(hostEnv, hostPlatform),
          ...urlRewriteEnv,
        },
      };
    };

  const withTransientCredential: GitTransientCredentialService["Service"]["withTransientCredential"] =
    <A, E, R>(
      input: WithTransientCredentialInput,
      use: (ctx: TransientCredentialExecutionContext) => Effect.Effect<A, E, R>,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const rawSecret = Redacted.value(input.secret);
          if (
            containsControlCharacters(input.username) ||
            containsControlCharacters(rawSecret) ||
            containsControlCharacters(input.host) ||
            containsControlCharacters(input.normalizedPath)
          ) {
            return yield* Effect.die(
              new Error("Transient credential input contained disallowed control characters."),
            );
          }

          const ipcToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
          const expectedHost = normalizeCredentialHost(input.protocol, input.host);

          const slot = {
            username: input.username,
            secret: rawSecret,
            deliveryCount: 0,
            rejectedRedirect: false,
            disposed: false,
          };

          const respondSocket = Effect.fnUntraced(function* (socket: Socket.Socket) {
            const pull = yield* Socket.readerBytes(socket);
            const writer = yield* socket.writer;
            const writeJson = (statusCode: number, payload: Record<string, unknown>) =>
              writer.write(encodeHttpJsonResponse(statusCode, payload));

            if (slot.disposed) {
              return yield* writeJson(403, { ok: false });
            }

            let buffer = Buffer.alloc(0);
            let headerEnd = -1;
            const headerMarker = Buffer.from("\r\n\r\n", "ascii");
            while (headerEnd < 0) {
              const batch = yield* pull;
              buffer = Buffer.concat([buffer, ...batch]);
              headerEnd = buffer.indexOf(headerMarker);
              if (headerEnd < 0 && buffer.length > 16_384) {
                return yield* writeJson(413, { ok: false });
              }
            }

            const headerText = buffer.subarray(0, headerEnd).toString("latin1");
            const headerLines = headerText.split("\r\n");
            const [method = "", requestUrl = ""] = (headerLines[0] ?? "").split(" ");
            if (method !== "POST" || requestUrl !== "/credential" || slot.disposed) {
              return yield* writeJson(403, { ok: false });
            }

            let contentLength = 0;
            for (const line of headerLines.slice(1)) {
              const colon = line.indexOf(":");
              if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "content-length") {
                const parsedLen = Number.parseInt(line.slice(colon + 1).trim(), 10);
                if (!Number.isFinite(parsedLen) || parsedLen < 0) {
                  return yield* writeJson(400, { ok: false });
                }
                contentLength = parsedLen;
              }
            }
            if (contentLength > MAX_IPC_BODY_BYTES) {
              return yield* writeJson(413, { ok: false });
            }

            const bodyStart = headerEnd + 4;
            while (buffer.length - bodyStart < contentLength) {
              const batch = yield* pull;
              buffer = Buffer.concat([buffer, ...batch]);
              if (buffer.length - bodyStart > MAX_IPC_BODY_BYTES) {
                return yield* writeJson(413, { ok: false });
              }
            }

            if (slot.disposed) {
              return yield* writeJson(403, { ok: false });
            }

            const parsed = parseIpcJsonBody(
              buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8"),
            );
            if (!parsed) {
              return yield* writeJson(400, { ok: false });
            }

            if (
              typeof parsed.token !== "string" ||
              !constantTimeTokenMatch(ipcToken, parsed.token)
            ) {
              return yield* writeJson(403, { ok: false });
            }

            if (slot.deliveryCount >= MAX_CREDENTIAL_DELIVERIES) {
              return yield* writeJson(403, { ok: false, reason: "budget_exhausted" });
            }

            const attrs = parsed.attrs ?? {};
            const incomingProtocol =
              typeof attrs.protocol === "string" ? attrs.protocol.trim().toLowerCase() : "";
            const incomingHostRaw = typeof attrs.host === "string" ? attrs.host.trim() : "";
            const incomingPathRaw = typeof attrs.path === "string" ? attrs.path.trim() : "";

            const isProtocolAllowed =
              incomingProtocol === input.protocol ||
              (input.protocol === "http" && incomingProtocol === "https");
            if (!isProtocolAllowed) {
              slot.rejectedRedirect = true;
              slot.disposed = true;
              slot.secret = "";
              slot.username = "";
              return yield* writeJson(403, { ok: false, reason: "downgrade_redirect" });
            }

            const effectiveIncomingProtocol = incomingProtocol as "http" | "https";
            const incomingHost = normalizeCredentialHost(
              effectiveIncomingProtocol,
              incomingHostRaw,
            );
            if (incomingHost !== expectedHost) {
              slot.rejectedRedirect = true;
              slot.disposed = true;
              slot.secret = "";
              slot.username = "";
              return yield* writeJson(403, { ok: false, reason: "cross_host_redirect" });
            }

            const incomingPath = normalizeCredentialPath(incomingPathRaw);
            if (incomingPath !== input.normalizedPath) {
              slot.rejectedRedirect = true;
              slot.disposed = true;
              slot.secret = "";
              slot.username = "";
              return yield* writeJson(403, { ok: false, reason: "path_mismatch" });
            }

            slot.deliveryCount += 1;
            return yield* writeJson(200, {
              ok: true,
              username: slot.username,
              password: slot.secret,
            });
          });

          const disposeNow = () => {
            slot.disposed = true;
            slot.secret = "";
            slot.username = "";
          };

          const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 }).pipe(
            Effect.orDie,
          );
          yield* Effect.addFinalizer(() => Effect.sync(disposeNow));
          if (server.address._tag !== "InetAddressV4" && server.address._tag !== "InetAddressV6") {
            return yield* Effect.die(new Error("Failed to bind transient credential IPC port."));
          }
          const port = server.address.port;
          yield* server
            .run((socket) => Effect.scoped(respondSocket(socket)).pipe(Effect.ignore))
            .pipe(Effect.ignore, Effect.forkScoped);

          let helperCommand: string;
          const nodeExec =
            hostPlatform === "win32" ? executablePath.replaceAll("\\", "/") : executablePath;
          if (isExecutable) {
            helperCommand = `!${quoteShSingle(nodeExec)} __git-credential-helper`;
          } else {
            const tempDir = yield* fs
              .makeTempDirectoryScoped({ prefix: "t3code-git-cred-" })
              .pipe(Effect.orDie);
            if (hostPlatform !== "win32") {
              yield* fs.chmod(tempDir, 0o700).pipe(Effect.ignore);
            }
            const scriptPath = path.join(tempDir, "helper.mjs");
            yield* fs.writeFileString(scriptPath, CREDENTIAL_HELPER_SCRIPT).pipe(Effect.orDie);
            if (hostPlatform !== "win32") {
              yield* fs.chmod(scriptPath, 0o600).pipe(Effect.ignore);
            }
            const normalizedScript =
              hostPlatform === "win32" ? scriptPath.replaceAll("\\", "/") : scriptPath;
            helperCommand = `!${quoteShSingle(nodeExec)} ${quoteShSingle(normalizedScript)}`;
          }

          const { overrideRemoteUrl, urlRewriteEnv } = buildStrippedRemoteAliasOverride(
            input.strippedUrl,
          );

          const env: NodeJS.ProcessEnv = {
            ...unsetInheritedTraceEnv(hostEnv, hostPlatform),
            ...urlRewriteEnv,
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
            GIT_ASKPASS: "",
            SSH_ASKPASS: "",
            SSH_ASKPASS_REQUIRE: "never",
            ELECTRON_RUN_AS_NODE: "1",
            NODE_OPTIONS: undefined,
            T3_GIT_CRED_IPC_URL: `http://127.0.0.1:${port}/credential`,
            T3_GIT_CRED_IPC_TOKEN: ipcToken,
          };

          const gitArgsPrefix = [
            "-c",
            "credential.helper=",
            "-c",
            "credential.useHttpPath=true",
            "-c",
            `credential.helper=${helperCommand}`,
          ];

          return yield* use({
            gitArgsPrefix,
            env,
            overrideRemoteUrl,
            hasDelivered: () => slot.deliveryCount > 0,
            wasRedirectRejected: () => slot.rejectedRedirect,
            disposeNow,
          }).pipe(Effect.ensuring(Effect.sync(disposeNow)));
        }),
      );

  const persistHostCredential: GitTransientCredentialService["Service"]["persistHostCredential"] =
    Effect.fn("GitTransientCredentialService.persistHostCredential")(function* (input) {
      const rawSecret = Redacted.value(input.secret);
      if (
        containsControlCharacters(input.username) ||
        containsControlCharacters(rawSecret) ||
        containsControlCharacters(input.protocol) ||
        containsControlCharacters(input.host) ||
        containsControlCharacters(input.path)
      ) {
        return "failed";
      }

      const normalizedHost = normalizeCredentialHost(input.protocol, input.host);
      // Always serialize per host so a `credential.useHttpPath` flip between path and host
      // cannot let two saves race against the same host record.
      const hostLockKey = `${input.protocol}://${normalizedHost}`;

      const lock = getScopeLock(hostLockKey);
      return yield* lock.withPermit(
        Effect.gen(function* () {
          if (input.canSaveNow) {
            const gate = yield* input.canSaveNow();
            if (gate === "cancelled") return "not_requested" as const;
            if (gate === "no_permission") return "skipped_no_permission" as const;
          }

          const parsedTarget = parseRemoteUrlForAuth(
            `${input.protocol}://${input.host}/${input.path}`,
          );
          if (!parsedTarget) return "failed";

          const hostConfig = yield* readHostCredentialConfig(parsedTarget).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Environment, hostEnv),
            Effect.provideService(HostProcess.Platform, hostPlatform),
          );
          if (hostConfig.helperState === "not_configured") {
            return "not_configured";
          }
          if (
            isHelperTrustDowngraded(
              input.expectedHelperState,
              hostConfig.helperState,
              input.requireTrustedHelper,
            )
          ) {
            return "failed";
          }
          if (hostConfig.helperScope !== input.helperScope) {
            // Refuse to silently save when helperScope changed mid-flight; reuse `failed`
            // on the wire to stay compatible with older clients decoding the closed enum.
            yield* Effect.logWarning(
              "Skipping Git credential persistence because host credential helper scope changed.",
              { expectedScope: input.helperScope, actualScope: hostConfig.helperScope },
            );
            return "failed";
          }

          const verifiedScope = hostConfig.helperScope;
          const genScopeKey =
            verifiedScope === "path"
              ? `${input.protocol}://${normalizedHost}/${input.normalizedPath}`
              : `${input.protocol}://${normalizedHost}`;

          const latestGen = latestVerifiedGenByScope.get(genScopeKey) ?? 0;
          if (input.verifiedGen < latestGen) {
            return "submitted";
          }

          const env: NodeJS.ProcessEnv = {
            ...hostEnv,
            ...unsetInheritedRepositoryEnv(hostEnv, hostPlatform),
            ...unsetInheritedTraceEnv(hostEnv, hostPlatform),
            GIT_OPTIONAL_LOCKS: "0",
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
            GIT_ASKPASS: "",
            LANGUAGE: "C",
          };
          const resolved = yield* resolveSpawnCommand("git", [], { env }).pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          );
          if (!resolved) return "failed";

          if (input.canSaveNow) {
            const gateBeforeSpawn = yield* input.canSaveNow();
            if (gateBeforeSpawn === "cancelled") return "not_requested" as const;
            if (gateBeforeSpawn === "no_permission") return "skipped_no_permission" as const;
          }
          if (input.isCancelledNow?.()) {
            return "not_requested" as const;
          }

          latestVerifiedGenByScope.set(genScopeKey, input.verifiedGen);

          const executable = resolved.shell ? "git" : resolved.command;
          const useHttpPathArg = `credential.useHttpPath=${verifiedScope === "path" ? "true" : "false"}`;
          const approveArgs = ["-c", useHttpPathArg, "credential", "approve"];
          const fillArgs = ["-c", useHttpPathArg, "credential", "fill"];
          const scopeLines = [
            `protocol=${input.protocol}`,
            `host=${input.host}`,
            ...(verifiedScope === "path" && input.path.length > 0 ? [`path=${input.path}`] : []),
          ];
          const approveStdinPayload = `${[
            ...scopeLines,
            `username=${input.username}`,
            `password=${rawSecret}`,
            "",
          ].join("\n")}\n`;
          const fillStdinPayload = `${[
            ...scopeLines,
            ...(input.username.length > 0 ? [`username=${input.username}`] : []),
            "",
          ].join("\n")}\n`;

          const runApproveAndVerify = Effect.gen(function* () {
            const approveResult = yield* Effect.scoped(
              Effect.gen(function* () {
                const child = yield* spawner.spawn(
                  ChildProcess.make(executable, approveArgs, {
                    cwd: NodeOS.tmpdir(),
                    env,
                    forceKillAfter: "1 second",
                    ...(runsGitWithoutConsole(hostPlatform, executable, approveArgs)
                      ? { detached: true, windowsHide: true }
                      : {}),
                  }),
                );
                const [exitCode, stderr] = yield* Effect.all(
                  [
                    child.exitCode,
                    Stream.decodeText(child.stderr).pipe(Stream.mkString),
                    Stream.run(Stream.encodeText(Stream.make(approveStdinPayload)), child.stdin),
                  ],
                  { concurrency: "unbounded" },
                );
                return { exitCode, stderr };
              }),
            );
            if (
              approveResult.exitCode !== 0 ||
              APPROVE_ERROR_STDERR_PATTERN.test(approveResult.stderr)
            ) {
              return "failed" as const;
            }

            // `git credential approve` exits 0 even when a helper fails or silently rejects a
            // write; verify via non-interactive read-only `git credential fill`.
            const fillResult = yield* Effect.scoped(
              Effect.gen(function* () {
                const child = yield* spawner.spawn(
                  ChildProcess.make(executable, fillArgs, {
                    cwd: NodeOS.tmpdir(),
                    env,
                    forceKillAfter: "1 second",
                    ...(runsGitWithoutConsole(hostPlatform, executable, fillArgs)
                      ? { detached: true, windowsHide: true }
                      : {}),
                  }),
                );
                const [exitCode, stdout] = yield* Effect.all(
                  [
                    child.exitCode,
                    Stream.decodeText(child.stdout).pipe(Stream.mkString),
                    Stream.run(Stream.encodeText(Stream.make(fillStdinPayload)), child.stdin),
                  ],
                  { concurrency: "unbounded" },
                );
                return { exitCode, stdout };
              }),
            );
            if (fillResult.exitCode !== 0) {
              return "failed" as const;
            }
            const filledAttrs = parseCredentialFillAttrs(fillResult.stdout);
            if (filledAttrs.password !== rawSecret) {
              return "failed" as const;
            }
            if (input.username.length > 0 && filledAttrs.username !== input.username) {
              return "failed" as const;
            }
            return "submitted" as const;
          }).pipe(
            Effect.timeoutOption(CREDENTIAL_APPROVE_TIMEOUT_MS),
            Effect.map((opt) => (Option.isNone(opt) ? ("timed_out" as const) : opt.value)),
            Effect.catchCause(() => Effect.succeed("failed" as const)),
          );

          return yield* runApproveAndVerify;
        }),
      );
    });

  return GitTransientCredentialService.of({
    createStrippedRemoteOverride,
    withTransientCredential,
    persistHostCredential,
  });
});

export const layer = Layer.effect(GitTransientCredentialService, make);
