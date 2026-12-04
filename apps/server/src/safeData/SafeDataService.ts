// @effect-diagnostics nodeBuiltinImport:off -- loopback HTTP transport and host-owned daemon spawning bypass proxy env vars and ACP process trees.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import {
  DEFAULT_SAFE_DATA_SETTINGS,
  type SafeDataHealthResponse,
  type SafeDataSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

const DAEMON_START_TIMEOUT_MS = 10_000;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const PROXY_REQUEST_TIMEOUT_MS = 60_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class SafeDataDisabledError extends Schema.TaggedError<SafeDataDisabledError>()(
  "SafeDataDisabledError",
  {},
) {
  override get message(): string {
    return "Safe Data protection is disabled in server settings.";
  }
}

export class SafeDataDaemonUnavailableError extends Schema.TaggedError<SafeDataDaemonUnavailableError>()(
  "SafeDataDaemonUnavailableError",
  {
    reason: Schema.Literals([
      "not_running",
      "unhealthy",
      "start_failed",
      "invalid_runtime",
      "invalid_endpoint",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not_running":
        return "safe-data-daemon is not running; spreadsheet intake is blocked (fail-closed).";
      case "unhealthy":
        return "safe-data-daemon failed its loopback health probe.";
      case "start_failed":
        return "Failed to start host-owned safe-data-daemon.";
      case "invalid_runtime":
        return "safe-data-daemon runtime.json is missing or invalid.";
      case "invalid_endpoint":
        return "Configured Safe Data daemon endpoint must target loopback 127.0.0.1.";
    }
  }
}

export class SafeDataProxyError extends Schema.TaggedError<SafeDataProxyError>()(
  "SafeDataProxyError",
  {
    reason: Schema.Literals(["redirect_refused", "upstream_error", "request_aborted"]),
    statusCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "redirect_refused":
        return "Refused HTTP redirect from safe-data-daemon.";
      case "upstream_error":
        return "Failed to communicate with safe-data-daemon over loopback.";
      case "request_aborted":
        return "Safe Data proxy request was aborted.";
    }
  }
}

export type SafeDataServiceError =
  | SafeDataDisabledError
  | SafeDataDaemonUnavailableError
  | SafeDataProxyError;

export const isSafeDataProxyError = Schema.is(SafeDataProxyError);

export interface SafeDataRuntimeTarget {
  readonly baseUrl: string;
  readonly host: string;
  readonly port: number;
  readonly panelToken: string;
  readonly pid: number;
  readonly dataDir: string;
}

export interface SafeDataForwardInput {
  readonly method: "GET" | "POST";
  readonly upstreamPath: string;
  readonly search?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyStream?: Stream.Stream<Uint8Array, unknown> | undefined;
}

export interface SafeDataForwardResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Stream.Stream<Uint8Array, SafeDataProxyError>;
}

const RuntimeInfoSchema = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  host: Schema.String,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  panel_token: Schema.String.check(Schema.isMinLength(1)),
  bridge_token: Schema.optionalKey(Schema.String),
  started_at: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  data_dir: Schema.String,
});
const decodeRuntimeInfo = Schema.decodeUnknownOption(Schema.fromJsonString(RuntimeInfoSchema));

export function resolveSafeDataDaemonDir(input: {
  readonly configuredDir?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDir: string;
  readonly join?: ((...segments: ReadonlyArray<string>) => string) | undefined;
}): string {
  const join = input.join ?? ((...segments: ReadonlyArray<string>) => segments.join("/"));
  const env = input.env ?? {};
  const configured = input.configuredDir?.trim();
  if (configured) return configured;
  const envHome = env.SAFE_DATA_DAEMON_HOME?.trim();
  if (envHome) return envHome;

  const { platform, homeDir } = input;
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "safe-data-daemon");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    return localAppData
      ? join(localAppData, "safe-data-daemon")
      : join(homeDir, "AppData", "Local", "safe-data-daemon");
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  return xdgDataHome
    ? join(xdgDataHome, "safe-data-daemon")
    : join(homeDir, ".local", "share", "safe-data-daemon");
}

function parseLoopbackEndpoint(
  endpoint: string,
): { readonly host: string; readonly port: number; readonly baseUrl: string } | null {
  try {
    const parsed = new URL(endpoint.trim());
    if (parsed.protocol !== "http:") return null;
    const hostname = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) return null;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      host: hostname === "localhost" ? "127.0.0.1" : hostname.replace(/^\[|\]$/gu, ""),
      port,
      baseUrl: `${parsed.protocol}//${parsed.host}`,
    };
  } catch {
    return null;
  }
}

function splitCommandLine(raw: string): ReadonlyArray<string> {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

const DROPPED_UPSTREAM_RESPONSE_HEADERS = new Set([
  "connection",
  "transfer-encoding",
  "content-encoding",
  "set-cookie",
  "clear-site-data",
]);

function sanitizeUpstreamResponseHeaders(
  rawHeaders: NodeHttp.IncomingHttpHeaders,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    if (DROPPED_UPSTREAM_RESPONSE_HEADERS.has(lower) || value === undefined) {
      continue;
    }
    sanitized[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  sanitized["cache-control"] = "no-store";
  sanitized["x-content-type-options"] = "nosniff";
  return sanitized;
}

function directProbeHealth(target: SafeDataRuntimeTarget): Promise<SafeDataHealthResponse | null> {
  return new Promise((resolve) => {
    const req = NodeHttp.request(
      {
        host: target.host,
        port: target.port,
        method: "GET",
        path: "/health",
        headers: {
          authorization: `Bearer ${target.panelToken}`,
          accept: "application/json",
        },
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            if (
              parsed &&
              typeof parsed === "object" &&
              (parsed as { readonly status?: unknown }).status === "ok"
            ) {
              resolve(parsed as SafeDataHealthResponse);
              return;
            }
          } catch {
            // Invalid JSON health response fails closed.
          }
          resolve(null);
        });
        res.on("error", () => resolve(null));
      },
    );
    req.setTimeout(HEALTH_PROBE_TIMEOUT_MS, () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

const writeChunkToRequest = (req: NodeHttp.ClientRequest, chunk: Uint8Array) =>
  Effect.callback<void, SafeDataProxyError>((resume) => {
    if (req.destroyed || req.writableEnded) {
      resume(Effect.fail(new SafeDataProxyError({ reason: "request_aborted" })));
      return;
    }
    try {
      const ok = req.write(chunk);
      if (ok) {
        resume(Effect.void);
      } else {
        const onDrain = () => {
          cleanup();
          resume(Effect.void);
        };
        const onError = (cause: Error) => {
          cleanup();
          resume(Effect.fail(new SafeDataProxyError({ reason: "upstream_error", cause })));
        };
        const cleanup = () => {
          req.off("drain", onDrain);
          req.off("error", onError);
        };
        req.on("drain", onDrain);
        req.on("error", onError);
        return Effect.sync(cleanup);
      }
    } catch (cause) {
      resume(Effect.fail(new SafeDataProxyError({ reason: "upstream_error", cause })));
    }
  });

export class SafeDataService extends Context.Service<
  SafeDataService,
  {
    readonly ensureReady: Effect.Effect<SafeDataRuntimeTarget, SafeDataServiceError>;
    readonly health: Effect.Effect<SafeDataHealthResponse, SafeDataServiceError>;
    readonly forward: (
      input: SafeDataForwardInput,
    ) => Effect.Effect<SafeDataForwardResponse, SafeDataServiceError>;
  }
>()("t3/safeData/SafeDataService") {}

interface SafeDataServiceOptions {
  readonly startTimeoutMs?: number | undefined;
}

const makeWithOptions = Effect.fn("SafeDataService.make")(function* (
  options?: SafeDataServiceOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const startMutex = yield* Semaphore.make(1);
  const startTimeoutMs = options?.startTimeoutMs ?? DAEMON_START_TIMEOUT_MS;

  let managedChild: NodeChildProcess.ChildProcess | null = null;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (managedChild && !managedChild.killed) {
        try {
          managedChild.kill("SIGTERM");
        } catch {
          // Ignore shutdown kill race.
        }
      }
      managedChild = null;
    }),
  );

  const readSettings = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.safeData),
    Effect.orElseSucceed(() => DEFAULT_SAFE_DATA_SETTINGS),
  );

  const resolveDataDir = (safeData: SafeDataSettings) =>
    resolveSafeDataDaemonDir({
      configuredDir: safeData.daemonDataDir,
      platform,
      env: environment,
      homeDir,
      join: pathService.join,
    });

  const readRuntimeTarget = Effect.fn("SafeDataService.readRuntimeTarget")(function* (
    safeData: SafeDataSettings,
  ) {
    const dataDir = resolveDataDir(safeData);
    const runtimePath = pathService.join(dataDir, "runtime.json");
    const exists = yield* fileSystem.exists(runtimePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return null;
    }
    const rawText = yield* fileSystem
      .readFileString(runtimePath)
      .pipe(Effect.orElseSucceed(() => ""));
    const decoded = decodeRuntimeInfo(rawText);
    if (Option.isNone(decoded)) {
      return yield* new SafeDataDaemonUnavailableError({ reason: "invalid_runtime" });
    }
    const info = decoded.value;
    if (!LOOPBACK_HOSTS.has(info.host.toLowerCase())) {
      return yield* new SafeDataDaemonUnavailableError({ reason: "invalid_runtime" });
    }
    let target: SafeDataRuntimeTarget = {
      baseUrl: `http://${info.host}:${info.port}`,
      host: info.host,
      port: info.port,
      panelToken: info.panel_token,
      pid: info.pid,
      dataDir,
    };
    const configuredEndpoint = safeData.daemonEndpoint.trim();
    if (configuredEndpoint.length > 0) {
      const parsed = parseLoopbackEndpoint(configuredEndpoint);
      if (!parsed) {
        return yield* new SafeDataDaemonUnavailableError({ reason: "invalid_endpoint" });
      }
      target = {
        ...target,
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
      };
    }
    const probed = yield* Effect.promise(() => directProbeHealth(target));
    return probed === null ? null : { target, health: probed };
  });

  const spawnHostOwnedDaemon = Effect.fn("SafeDataService.spawnHostOwnedDaemon")(function* (
    safeData: SafeDataSettings,
    dataDir: string,
  ) {
    const rawCommand =
      safeData.daemonCommand.trim() ||
      environment.SAFE_DATA_DAEMON_BIN?.trim() ||
      "safe-data-daemon";
    const rawCommandExists = yield* fileSystem
      .exists(rawCommand)
      .pipe(Effect.orElseSucceed(() => false));
    const commandParts = rawCommandExists ? [rawCommand] : splitCommandLine(rawCommand);
    const executable = commandParts[0];
    if (!executable) {
      return yield* new SafeDataDaemonUnavailableError({ reason: "start_failed" });
    }
    const args = [
      ...commandParts.slice(1),
      "start",
      "--data-dir",
      dataDir,
      ...(safeData.daemonPort !== null ? ["--port", String(safeData.daemonPort)] : []),
      "--json",
    ];

    let childExited = false;
    const child = yield* Effect.try({
      try: () =>
        // Spawned directly by T3 Server outside any ACP session process tree.
        NodeChildProcess.spawn(executable, args, {
          env: {
            ...environment,
            PYTHONUTF8: "1",
            SAFE_DATA_DAEMON_HOME: dataDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }),
      catch: (cause) => new SafeDataDaemonUnavailableError({ reason: "start_failed", cause }),
    });

    managedChild = child;
    child.on("exit", () => {
      childExited = true;
      if (managedChild === child) {
        managedChild = null;
      }
    });
    child.on("error", () => {
      childExited = true;
    });
    // Drain stdio pipes so the child never blocks on a full stdout/stderr buffer.
    child.stdout?.resume();
    child.stderr?.resume();

    const deadline = (yield* Clock.currentTimeMillis) + startTimeoutMs;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const discovered = yield* readRuntimeTarget(safeData).pipe(Effect.orElseSucceed(() => null));
      if (discovered !== null) {
        return discovered.target;
      }
      if (childExited) {
        return yield* new SafeDataDaemonUnavailableError({ reason: "start_failed" });
      }
      yield* Effect.sleep("100 millis");
    }
    return yield* new SafeDataDaemonUnavailableError({ reason: "start_failed" });
  });

  const ensureReady = Effect.fn("SafeDataService.ensureReady")(function* () {
    const safeData = yield* readSettings;
    if (!safeData.enabled) {
      return yield* new SafeDataDisabledError();
    }
    const existing = yield* readRuntimeTarget(safeData);
    if (existing !== null) {
      return existing.target;
    }
    if (!safeData.autoStartDaemon) {
      return yield* new SafeDataDaemonUnavailableError({ reason: "not_running" });
    }
    return yield* startMutex.withPermits(1)(
      Effect.gen(function* () {
        const rechecked = yield* readRuntimeTarget(safeData);
        if (rechecked !== null) {
          return rechecked.target;
        }
        const dataDir = resolveDataDir(safeData);
        return yield* spawnHostOwnedDaemon(safeData, dataDir);
      }),
    );
  });

  const health = Effect.fn("SafeDataService.health")(function* () {
    const target = yield* ensureReady();
    const probed = yield* Effect.promise(() => directProbeHealth(target));
    if (probed === null) {
      return yield* new SafeDataDaemonUnavailableError({ reason: "unhealthy" });
    }
    return probed;
  });

  const forward = Effect.fn("SafeDataService.forward")(function* (input: SafeDataForwardInput) {
    const target = yield* ensureReady();
    const search = input.search ?? "";
    const pathWithSearch = `${input.upstreamPath}${search}`;
    const requestHeaders: Record<string, string> = {
      ...input.headers,
      authorization: `Bearer ${target.panelToken}`,
      host: `${target.host}:${target.port}`,
    };

    const responseDeferred = yield* Deferred.make<NodeHttp.IncomingMessage, SafeDataProxyError>();
    const req = yield* Effect.try({
      try: () => {
        const clientReq = NodeHttp.request(
          {
            host: target.host,
            port: target.port,
            method: input.method,
            path: pathWithSearch,
            headers: requestHeaders,
            // Bypass HTTP_PROXY / HTTPS_PROXY env vars for local loopback communication.
            agent: false,
          },
          (res) => {
            Deferred.doneUnsafe(responseDeferred, Effect.succeed(res));
          },
        );
        clientReq.setTimeout(PROXY_REQUEST_TIMEOUT_MS, () => {
          clientReq.destroy(new Error("Loopback request timed out"));
        });
        clientReq.on("error", (cause) => {
          Deferred.doneUnsafe(
            responseDeferred,
            Effect.fail(new SafeDataProxyError({ reason: "upstream_error", cause })),
          );
        });
        return clientReq;
      },
      catch: (cause) => new SafeDataProxyError({ reason: "upstream_error", cause }),
    });

    if (input.method === "POST" && input.bodyStream !== undefined) {
      yield* input.bodyStream.pipe(
        Stream.mapError((cause) => new SafeDataProxyError({ reason: "upstream_error", cause })),
        Stream.runForEach((chunk) => writeChunkToRequest(req, chunk)),
        Effect.andThen(Effect.sync(() => req.end())),
        Effect.onError(() => Effect.sync(() => req.destroy())),
        Effect.forkChild,
      );
    } else {
      req.end();
    }

    const res = yield* Deferred.await(responseDeferred).pipe(
      Effect.onInterrupt(() => Effect.sync(() => req.destroy())),
    );
    const status = res.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      res.resume();
      return yield* new SafeDataProxyError({ reason: "redirect_refused", statusCode: status });
    }
    const headers = sanitizeUpstreamResponseHeaders(res.headers);
    const body = Stream.callback<Uint8Array, SafeDataProxyError>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          res.on("data", (chunk: Buffer) => {
            Queue.offerUnsafe(queue, new Uint8Array(chunk));
          });
          res.on("end", () => {
            Queue.endUnsafe(queue);
          });
          res.on("error", (cause) => {
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(new SafeDataProxyError({ reason: "upstream_error", cause })),
            );
          });
          return res;
        }),
        (incoming) => Effect.sync(() => incoming.destroy()),
      ),
    );
    return { status, headers, body } satisfies SafeDataForwardResponse;
  });

  // Proactive host-owned startup outside ACP when safeData.enabled is already true, and on toggle.
  const initial = yield* readSettings;
  if (initial.enabled && initial.autoStartDaemon) {
    yield* ensureReady().pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Initial Safe Data daemon startup skipped.", {
          tag: error._tag,
          message: error.message,
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
  }
  const changes = yield* serverSettings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((settings) =>
      settings.safeData.enabled && settings.safeData.autoStartDaemon
        ? ensureReady().pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Safe Data daemon startup on settings change failed.", {
                tag: error._tag,
                message: error.message,
              }),
            ),
            Effect.ignore,
          )
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  return SafeDataService.of({
    ensureReady: ensureReady(),
    health: health(),
    forward,
  });
});

export const layer = Layer.effect(SafeDataService, makeWithOptions());
