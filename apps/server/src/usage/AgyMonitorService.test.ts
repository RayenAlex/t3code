import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Context from "effect/Context";
import * as NetAddress from "effect/net/NetAddress";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AgyMonitorService from "./AgyMonitorService.ts";

function findFreePort() {
  return Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 18787;
      server.close(() => resume(Effect.succeed(port)));
    });
  });
}

it.live("discovers plugin or sibling standalone.mjs and rejects invalid paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-monitor-discovery-" });
    const home = path.join(root, "home");
    const worktree = path.join(root, "workspace", "t3code");
    const pluginScript = path.join(
      home,
      ".gemini",
      "config",
      "plugins",
      "agy-monitor",
      "sidecars",
      "panel",
      "standalone.mjs",
    );
    const siblingScript = path.join(
      root,
      "workspace",
      "AGY-Monitor",
      "sidecars",
      "panel",
      "standalone.mjs",
    );
    yield* fs.makeDirectory(worktree, { recursive: true });
    yield* fs.makeDirectory(path.dirname(siblingScript), { recursive: true });
    yield* fs.writeFileString(siblingScript, "// sibling\n");

    const port = yield* findFreePort();
    const run = <A>(
      effect: Effect.Effect<A, never, AgyMonitorService.AgyMonitorService>,
      extraEnv: Record<string, string> = {},
    ) =>
      effect.pipe(
        Effect.provide(
          AgyMonitorService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                FetchHttpClient.layer,
                Layer.succeed(HostProcess.HomeDirectory, home),
                Layer.succeed(HostProcess.WorkingDirectory, worktree),
                Layer.succeed(HostProcess.Environment, extraEnv),
                Layer.succeed(HostProcess.IsExecutable, false),
                Layer.succeed(HostProcess.ExecutablePath, process.execPath),
              ),
            ),
          ),
        ),
      );

    const siblingStatus = yield* run(
      Effect.gen(function* () {
        const svc = yield* AgyMonitorService.AgyMonitorService;
        return yield* svc.status({ port });
      }),
    );
    expect(siblingStatus).toEqual({
      status: "stopped",
      managed: false,
      port,
      discoveredPath: siblingScript,
      pid: null,
      errorReason: null,
    });

    yield* fs.makeDirectory(path.dirname(pluginScript), { recursive: true });
    yield* fs.writeFileString(pluginScript, "// plugin\n");
    const pluginStatus = yield* run(
      Effect.gen(function* () {
        const svc = yield* AgyMonitorService.AgyMonitorService;
        return yield* svc.status({ port });
      }),
    );
    expect(pluginStatus.discoveredPath).toBe(pluginScript);

    const badPath = path.join(root, "evil.mjs");
    yield* fs.writeFileString(badPath, "// not standalone\n");
    const invalidStart = yield* run(
      Effect.gen(function* () {
        const svc = yield* AgyMonitorService.AgyMonitorService;
        return yield* svc.start({ port, standalonePath: badPath });
      }),
    );
    expect(invalidStart).toMatchObject({
      status: "stopped",
      errorReason: "invalid_path",
    });

    const emptyRoot = path.join(root, "empty");
    yield* fs.makeDirectory(emptyRoot, { recursive: true });
    const notFound = yield* Effect.gen(function* () {
      const svc = yield* AgyMonitorService.AgyMonitorService;
      return yield* svc.start({ port });
    }).pipe(
      Effect.provide(
        AgyMonitorService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              Layer.succeed(HostProcess.HomeDirectory, emptyRoot),
              Layer.succeed(HostProcess.WorkingDirectory, emptyRoot),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
            ),
          ),
        ),
      ),
    );
    expect(notFound).toMatchObject({
      status: "stopped",
      discoveredPath: null,
      errorReason: "not_found",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("starts a managed AGY-Monitor process, reports readiness, and stops it cleanly", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-monitor-proc-" });
    const script = path.join(root, "AGY-Monitor", "sidecars", "panel", "standalone.mjs");
    yield* fs.makeDirectory(path.dirname(script), { recursive: true });
    yield* fs.writeFileString(
      script,
      `
import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || 8787);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<!doctype html><title>AGY Monitor</title><body>ok</body>");
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
});
`,
    );

    const port = yield* findFreePort();
    const serviceScope = yield* Scope.make("parallel");
    const context = yield* Layer.buildWithScope(
      AgyMonitorService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.succeed(HostProcess.WorkingDirectory, root),
            Layer.succeed(HostProcess.Environment, process.env),
            Layer.succeed(HostProcess.IsExecutable, false),
            Layer.succeed(HostProcess.ExecutablePath, process.execPath),
          ),
        ),
      ),
      serviceScope,
    );
    const svc = Context.get(context, AgyMonitorService.AgyMonitorService);

    const started = yield* svc.start({ port });
    expect(started).toMatchObject({
      status: "running",
      managed: true,
      port,
      discoveredPath: script,
      errorReason: null,
    });
    expect(started.pid).toBeTypeOf("number");

    const whileRunning = yield* svc.status({ port });
    expect(whileRunning).toEqual(started);

    const stopped = yield* svc.stop({ port });
    expect(stopped).toMatchObject({
      status: "stopped",
      managed: false,
      port,
      pid: null,
      errorReason: null,
    });

    yield* Scope.close(serviceScope, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("times out AGY-Monitor status and closes a stalled loopback response body", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-monitor-stall-" });
    const server = yield* HttpServer.HttpServer;
    if (!NetAddress.isInetAddress(server.address)) {
      return yield* Effect.die(new Error("Expected a loopback TCP server"));
    }
    const { port } = server.address;
    const closed = yield* Deferred.make<void>();
    const body = Stream.make(new TextEncoder().encode("<title>AGY Monitor")).pipe(
      Stream.concat(Stream.never),
      Stream.ensuring(Deferred.succeed(closed, undefined)),
    );
    yield* server.serve(
      Effect.succeed(HttpServerResponse.stream(body, { contentType: "text/html" })),
    );

    const [elapsed, status] = yield* Effect.gen(function* () {
      const svc = yield* AgyMonitorService.AgyMonitorService;
      return yield* svc.status({ port }).pipe(Effect.timed, Effect.timeout(1_200));
    }).pipe(
      Effect.provide(
        AgyMonitorService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              Layer.succeed(HostProcess.HomeDirectory, root),
              Layer.succeed(HostProcess.WorkingDirectory, root),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
            ),
          ),
        ),
      ),
    );
    expect(status).toMatchObject({ status: "stopped", managed: false, port });
    expect(Duration.toMillis(elapsed)).toBeLessThan(1_100);
    yield* Deferred.await(closed).pipe(Effect.timeout(300));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest)),
  ),
);

it.live("reports exit_before_ready and port_in_use without hanging", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-monitor-fail-" });
    const failingScript = path.join(root, "AGY-Monitor", "sidecars", "panel", "standalone.mjs");
    yield* fs.makeDirectory(path.dirname(failingScript), { recursive: true });
    yield* fs.writeFileString(failingScript, "process.exit(1);\n");

    const port = yield* findFreePort();
    const exited = yield* Effect.gen(function* () {
      const svc = yield* AgyMonitorService.AgyMonitorService;
      return yield* svc.start({ port });
    }).pipe(
      Effect.provide(
        AgyMonitorService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              Layer.succeed(HostProcess.HomeDirectory, root),
              Layer.succeed(HostProcess.WorkingDirectory, root),
              Layer.succeed(HostProcess.Environment, process.env),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
            ),
          ),
        ),
      ),
    );
    expect(exited).toMatchObject({
      status: "stopped",
      managed: false,
      errorReason: "exit_before_ready",
    });

    const foreignHttp = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response("<html><title>Other App</title></html>", { status: 200 }),
        ),
      ),
    );
    const conflict = yield* Effect.gen(function* () {
      const svc = yield* AgyMonitorService.AgyMonitorService;
      return yield* svc.start({ port });
    }).pipe(
      Effect.provide(
        AgyMonitorService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, foreignHttp),
              Layer.succeed(HostProcess.HomeDirectory, root),
              Layer.succeed(HostProcess.WorkingDirectory, root),
              Layer.succeed(HostProcess.Environment, process.env),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
            ),
          ),
        ),
      ),
    );
    expect(conflict).toMatchObject({
      status: "stopped",
      managed: false,
      errorReason: "port_in_use",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
