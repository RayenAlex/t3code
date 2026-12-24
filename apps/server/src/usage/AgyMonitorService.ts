import {
  AGY_MONITOR_DEFAULT_PORT,
  type AgyMonitorErrorReason,
  type AgyMonitorStartInput,
  type AgyMonitorStatus,
  type AgyMonitorStatusInput,
  type AgyMonitorStopInput,
} from "@t3tools/contracts/agyMonitor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const PROBE_TIMEOUT_MS = 800;
const STARTUP_TIMEOUT_MS = 8_000;
const STARTUP_POLL_MS = 100;
const MAX_ANCESTOR_SEARCH = 4;

type ProbeResult = "agy_monitor" | "other_service" | "stopped";

type ScriptLookup =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "invalid_path" }
  | { readonly kind: "not_found" };

interface ManagedProcess {
  readonly port: number;
  readonly scriptPath: string;
  readonly pid: number;
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
}

export class AgyMonitorService extends Context.Service<
  AgyMonitorService,
  {
    readonly status: (input: AgyMonitorStatusInput) => Effect.Effect<AgyMonitorStatus>;
    readonly start: (input: AgyMonitorStartInput) => Effect.Effect<AgyMonitorStatus>;
    readonly stop: (input: AgyMonitorStopInput) => Effect.Effect<AgyMonitorStatus>;
    readonly isRunningMonitorPort: (port: number) => Effect.Effect<boolean>;
  }
>()("t3/usage/AgyMonitorService") {}

function isAgyMonitorHtml(statusCode: number, body: string): boolean {
  return (statusCode === 200 || statusCode === 401) && body.includes("AGY Monitor");
}

function expandHome(rawPath: string, homeDir: string, path: Path.Path): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

const isReadableScript = Effect.fn("AgyMonitorService.isReadableScript")(function* (
  candidate: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.basename(candidate) !== "standalone.mjs") return false;
  const info = yield* fs.stat(candidate).pipe(Effect.option);
  return Option.isSome(info) && info.value.type === "File";
});

const resolveStandaloneScript = Effect.fn("AgyMonitorService.resolveStandaloneScript")(function* (
  explicitPath: string | undefined,
): Effect.fn.Return<ScriptLookup, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const workingDir = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;

  if (explicitPath !== undefined) {
    const resolved = path.resolve(workingDir, expandHome(explicitPath, homeDir, path));
    return (yield* isReadableScript(resolved))
      ? { kind: "found", path: resolved }
      : { kind: "invalid_path" };
  }

  const candidates: Array<string> = [];
  const envPath = env.AGY_MONITOR_STANDALONE_PATH?.trim();
  if (envPath) {
    candidates.push(path.resolve(workingDir, expandHome(envPath, homeDir, path)));
  }
  candidates.push(
    path.join(
      homeDir,
      ".gemini",
      "config",
      "plugins",
      "agy-monitor",
      "sidecars",
      "panel",
      "standalone.mjs",
    ),
  );

  let currentDir = path.resolve(workingDir);
  for (let depth = 0; depth <= MAX_ANCESTOR_SEARCH; depth++) {
    candidates.push(
      path.join(currentDir, "AGY-Monitor", "sidecars", "panel", "standalone.mjs"),
      path.join(currentDir, "agy-monitor", "sidecars", "panel", "standalone.mjs"),
    );
    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }

  for (const candidate of candidates) {
    if (yield* isReadableScript(candidate)) {
      return { kind: "found", path: candidate };
    }
  }
  return { kind: "not_found" };
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const homeDir = yield* HostProcess.HomeDirectory;
  const workingDir = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const platform = yield* HostProcess.Platform;

  const serviceScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(serviceScope, Exit.void));

  const actionLock = Semaphore.makeUnsafe(1);
  const managedRef = yield* Ref.make<ManagedProcess | null>(null);

  const provideHostContext = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
      Effect.provideService(HostProcess.WorkingDirectory, workingDir),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.IsExecutable, isExecutable),
      Effect.provideService(HostProcess.Platform, platform),
    );

  const probePort = Effect.fn("AgyMonitorService.probePort")(function* (
    port: number,
  ): Effect.fn.Return<ProbeResult> {
    const result = yield* HttpClient.withScope(httpClient)
      .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/`))
      .pipe(
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.map((body) =>
              isAgyMonitorHtml(response.status, body)
                ? ("agy_monitor" as const)
                : ("other_service" as const),
            ),
          ),
        ),
        Effect.scoped,
        Effect.timeoutOption(PROBE_TIMEOUT_MS),
        Effect.orElseSucceed(Option.none),
      );
    return Option.getOrElse(result, () => "stopped");
  });

  const activeManaged = Effect.fnUntraced(function* () {
    const current = yield* Ref.get(managedRef);
    if (current === null) return null;
    const running = yield* current.handle.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (running) return current;
    yield* Ref.set(managedRef, null);
    yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
    return null;
  });

  const stopManaged = Effect.fnUntraced(function* () {
    const current = yield* Ref.getAndSet(managedRef, null);
    if (current === null) return;
    yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
  });

  const readStatus = Effect.fnUntraced(function* (
    port: number,
    explicitPath: string | undefined,
    errorReason: AgyMonitorErrorReason | null = null,
  ): Effect.fn.Return<AgyMonitorStatus> {
    const [managed, lookup, probed] = yield* Effect.all([
      activeManaged(),
      provideHostContext(resolveStandaloneScript(explicitPath)),
      probePort(port),
    ]);
    const discoveredPath = lookup.kind === "found" ? lookup.path : null;
    const owned = managed !== null && managed.port === port;
    if (probed === "agy_monitor") {
      return {
        status: "running",
        managed: owned,
        port,
        discoveredPath: owned ? managed.scriptPath : discoveredPath,
        pid: owned ? managed.pid : null,
        errorReason: null,
      };
    }
    return {
      status: "stopped",
      managed: false,
      port,
      discoveredPath,
      pid: null,
      errorReason,
    };
  });

  const status = Effect.fn("AgyMonitorService.status")(function* (
    input: AgyMonitorStatusInput,
  ): Effect.fn.Return<AgyMonitorStatus> {
    return yield* readStatus(input.port ?? AGY_MONITOR_DEFAULT_PORT, input.standalonePath);
  });

  const start = Effect.fn("AgyMonitorService.start")(function* (
    input: AgyMonitorStartInput,
  ): Effect.fn.Return<AgyMonitorStatus> {
    return yield* actionLock.withPermits(1)(
      Effect.gen(function* () {
        const port = input.port ?? AGY_MONITOR_DEFAULT_PORT;
        const probed = yield* probePort(port);
        if (probed === "agy_monitor") {
          return yield* readStatus(port, input.standalonePath);
        }
        if (probed === "other_service") {
          return yield* readStatus(port, input.standalonePath, "port_in_use");
        }

        const lookup = yield* provideHostContext(resolveStandaloneScript(input.standalonePath));
        if (lookup.kind !== "found") {
          return {
            status: "stopped" as const,
            managed: false,
            port,
            discoveredPath: null,
            pid: null,
            errorReason: lookup.kind,
          };
        }

        const nodePath = yield* provideHostContext(resolveNodeExecutable("Antigravity", env)).pipe(
          Effect.option,
        );
        if (Option.isNone(nodePath)) {
          return yield* readStatus(port, input.standalonePath, "spawn_failed");
        }

        yield* stopManaged();
        const childScope = yield* Scope.fork(serviceScope);
        const childEnv: NodeJS.ProcessEnv = {
          ...env,
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: undefined,
          WATCH_REPORT_DEPENDENCIES: undefined,
        };
        const spawned = yield* spawner
          .spawn(
            ChildProcess.make(
              nodePath.value,
              [lookup.path, "--host", "127.0.0.1", "--port", String(port)],
              {
                cwd: path.dirname(lookup.path),
                env: childEnv,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              },
            ),
          )
          .pipe(Scope.provide(childScope), Effect.option);

        if (Option.isNone(spawned)) {
          yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
          return yield* readStatus(port, input.standalonePath, "spawn_failed");
        }

        const handle = spawned.value;
        const readiness = yield* Effect.raceFirst(
          waitForHttpReady({
            baseUrl: `http://127.0.0.1:${port}`,
            path: "/",
            timeoutMs: STARTUP_TIMEOUT_MS,
            intervalMs: STARTUP_POLL_MS,
            probeTimeoutMs: PROBE_TIMEOUT_MS,
            accept: (body) => Effect.succeed(body.includes("AGY Monitor")),
            makeError: () => "timeout" as const,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.as("ready" as const),
            Effect.catch((reason) => Effect.succeed(reason)),
          ),
          handle.exitCode.pipe(
            Effect.as("exit_before_ready" as const),
            Effect.orElseSucceed(() => "exit_before_ready" as const),
          ),
        );

        if (readiness !== "ready") {
          yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
          return yield* readStatus(port, input.standalonePath, readiness);
        }

        yield* Ref.set(managedRef, {
          port,
          scriptPath: lookup.path,
          pid: handle.pid,
          scope: childScope,
          handle,
        });
        return {
          status: "running" as const,
          managed: true,
          port,
          discoveredPath: lookup.path,
          pid: handle.pid,
          errorReason: null,
        };
      }),
    );
  });

  const stop = Effect.fn("AgyMonitorService.stop")(function* (
    input: AgyMonitorStopInput,
  ): Effect.fn.Return<AgyMonitorStatus> {
    return yield* actionLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(managedRef);
        const port = input.port ?? current?.port ?? AGY_MONITOR_DEFAULT_PORT;
        if (current !== null && (input.port === undefined || current.port === input.port)) {
          yield* stopManaged();
        }
        return yield* readStatus(port, undefined);
      }),
    );
  });

  const isRunningMonitorPort = Effect.fn("AgyMonitorService.isRunningMonitorPort")(function* (
    port: number,
  ): Effect.fn.Return<boolean> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
    return (yield* probePort(port)) === "agy_monitor";
  });

  return AgyMonitorService.of({ status, start, stop, isRunningMonitorPort });
});

export const layer = Layer.effect(AgyMonitorService, make);
