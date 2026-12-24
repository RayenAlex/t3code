import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as NetAddress from "effect/net/NetAddress";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SafeDataService from "./SafeDataService.ts";

describe("SafeDataService and DocumentText guard", () => {
  it("resolves OS-native daemon directories and honors overrides", () => {
    expect(
      SafeDataService.resolveSafeDataDaemonDir({
        platform: "darwin",
        homeDir: "/Users/alice",
        env: {},
      }),
    ).toBe("/Users/alice/Library/Application Support/safe-data-daemon");

    expect(
      SafeDataService.resolveSafeDataDaemonDir({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
        join: (...parts) => parts.join("\\"),
      }),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\safe-data-daemon");

    expect(
      SafeDataService.resolveSafeDataDaemonDir({
        platform: "linux",
        homeDir: "/home/alice",
        env: { XDG_DATA_HOME: "/home/alice/.xdg-data" },
      }),
    ).toBe("/home/alice/.xdg-data/safe-data-daemon");

    expect(
      SafeDataService.resolveSafeDataDaemonDir({
        platform: "linux",
        homeDir: "/home/alice",
        env: { SAFE_DATA_DAEMON_HOME: "/custom/env/home" },
      }),
    ).toBe("/custom/env/home");

    expect(
      SafeDataService.resolveSafeDataDaemonDir({
        configuredDir: "/explicit/dir",
        platform: "linux",
        homeDir: "/home/alice",
        env: { SAFE_DATA_DAEMON_HOME: "/custom/env/home" },
      }),
    ).toBe("/explicit/dir");
  });

  it.effect("fails closed when disabled or when daemon is missing with autoStartDaemon=false", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const disabledLayer = SafeDataService.layer.pipe(
          Layer.provideMerge(
            ServerSettings.layerTest({
              safeData: {
                enabled: false,
                defaultTier: "L1",
                blockProtectedSpreadsheets: true,
                daemonEndpoint: "",
                daemonCommand: "",
                daemonDataDir: "",
                daemonPort: null,
                autoStartDaemon: false,
              },
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );
        const disabledExit = yield* Effect.exit(
          Effect.gen(function* () {
            const service = yield* SafeDataService.SafeDataService;
            return yield* service.ensureReady;
          }).pipe(Effect.provide(disabledLayer)),
        );
        expect(Exit.isFailure(disabledExit)).toBe(true);
        if (Exit.isFailure(disabledExit)) {
          expect(String(disabledExit.cause)).toContain("SafeDataDisabledError");
        }

        const missingDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-safedata-missing-" });
        const notRunningLayer = SafeDataService.layer.pipe(
          Layer.provideMerge(
            ServerSettings.layerTest({
              safeData: {
                enabled: true,
                defaultTier: "L1",
                blockProtectedSpreadsheets: true,
                daemonEndpoint: "",
                daemonCommand: "",
                daemonDataDir: missingDir,
                daemonPort: null,
                autoStartDaemon: false,
              },
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );
        const missingExit = yield* Effect.exit(
          Effect.gen(function* () {
            const service = yield* SafeDataService.SafeDataService;
            return yield* service.ensureReady;
          }).pipe(Effect.provide(notRunningLayer)),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);
        if (Exit.isFailure(missingExit)) {
          expect(String(missingExit.cause)).toContain("SafeDataDaemonUnavailableError");
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("probes loopback directly, refuses redirects, and closes stalled response bodies", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const server = yield* HttpServer.HttpServer;
        const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-safedata-runtime-" });
        const panelToken = "panel_token_secret_0123456789abcdef0123456789abcdef";
        const seenAuthHeaders: Array<string | undefined> = [];
        let stallHealth = false;
        const healthClosed = yield* Deferred.make<void>();
        const proxyClosed = yield* Deferred.make<void>();
        const stalledJson = (closed: Deferred.Deferred<void>) =>
          HttpServerResponse.stream(
            Stream.make(new TextEncoder().encode('{"status":')).pipe(
              Stream.concat(Stream.never),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
            { contentType: "application/json" },
          );

        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            seenAuthHeaders.push(request.headers.authorization);
            if (request.url === "/records-stall") return stalledJson(proxyClosed);
            if (request.url === "/health") {
              if (stallHealth) return stalledJson(healthClosed);
              if (request.headers.authorization !== `Bearer ${panelToken}`) {
                return HttpServerResponse.text(JSON.stringify({ detail: "unauthorized" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                });
              }
              return HttpServerResponse.text(
                JSON.stringify({
                  status: "ok",
                  pid: process.pid,
                  version: "0.1.0",
                  started_at: "2026-12-04T00:00:00Z",
                  role: "panel",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (request.url === "/redirect-test") {
              return HttpServerResponse.redirect("http://evil.example/", { status: 302 });
            }
            return HttpServerResponse.text(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }),
        );

        if (!NetAddress.isInetAddress(server.address)) {
          return yield* Effect.die(new Error("Expected InetAddress"));
        }

        yield* fs.writeFileString(
          path.join(dataDir, "runtime.json"),
          JSON.stringify({
            pid: process.pid,
            host: "127.0.0.1",
            port: server.address.port,
            bridge_token: "bridge_token_secret_0123456789abcdef0123456789abcdef",
            panel_token: panelToken,
            started_at: "2026-12-04T00:00:00Z",
            version: "0.1.0",
            data_dir: dataDir,
          }),
        );

        const layer = SafeDataService.layerWithOptions({ proxyBodyIdleTimeoutMs: 150 }).pipe(
          Layer.provideMerge(
            ServerSettings.layerTest({
              safeData: {
                enabled: true,
                defaultTier: "L1",
                blockProtectedSpreadsheets: true,
                daemonEndpoint: "",
                daemonCommand: "",
                daemonDataDir: dataDir,
                daemonPort: null,
                autoStartDaemon: false,
              },
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(HostProcess.Environment, {
              ...process.env,
              HTTP_PROXY: "http://127.0.0.1:1",
              HTTPS_PROXY: "http://127.0.0.1:1",
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        const result = yield* Effect.gen(function* () {
          const service = yield* SafeDataService.SafeDataService;
          const health = yield* service.health;
          const okResp = yield* service.forward({
            method: "GET",
            upstreamPath: "/records",
            headers: {},
          });
          const chunks = yield* okResp.body.pipe(Stream.runCollect);
          const redirectError = yield* Effect.flip(
            service.forward({
              method: "GET",
              upstreamPath: "/redirect-test",
              headers: {},
            }),
          );
          const stalled = yield* service.forward({
            method: "GET",
            upstreamPath: "/records-stall",
            headers: {},
          });
          expect(stalled.status).toBe(200);
          const proxiedChunks: Uint8Array[] = [];
          const proxyError = yield* stalled.body.pipe(
            Stream.runForEach((chunk) => Effect.sync(() => void proxiedChunks.push(chunk))),
            Effect.flip,
          );
          expect(proxyError.reason).toBe("upstream_error");
          expect(new TextDecoder().decode(proxiedChunks[0])).toBe('{"status":');
          yield* Deferred.await(proxyClosed).pipe(Effect.timeout("1 second"));

          stallHealth = true;
          const healthError = yield* service.ensureReady.pipe(
            Effect.flip,
            Effect.timeout("3 seconds"),
          );
          expect(healthError).toBeInstanceOf(SafeDataService.SafeDataDaemonUnavailableError);
          yield* Deferred.await(healthClosed).pipe(Effect.timeout("1 second"));
          return { health, okStatus: okResp.status, chunks, redirectError };
        }).pipe(Effect.provide(layer));

        expect(result.health.status).toBe("ok");
        expect(result.okStatus).toBe(200);
        expect(result.chunks.length).toBeGreaterThan(0);
        expect(seenAuthHeaders.every((header) => header === `Bearer ${panelToken}`)).toBe(true);
        expect(result.redirectError._tag).toBe("SafeDataProxyError");
        if (result.redirectError._tag === "SafeDataProxyError") {
          expect(result.redirectError.reason).toBe("redirect_refused");
        }
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest))),
  );

  it.live("spawns a host-owned daemon outside ACP with PYTHONUTF8=1 when missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-safedata-spawn-" });
        const scriptDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-safedata-bin-" });
        const binPath = path.join(scriptDir, "fake-safe-data-daemon");
        yield* fs.writeFileString(
          binPath,
          `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const args = process.argv.slice(2);
const dirIdx = args.indexOf("--data-dir");
const dataDir = dirIdx >= 0 ? args[dirIdx + 1] : process.env.SAFE_DATA_DAEMON_HOME;
const panelToken = "spawned_panel_token_0123456789abcdef0123456789abcdef";
const server = http.createServer((req, res) => {
  if (req.url === "/health" && req.headers.authorization === "Bearer " + panelToken) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      pid: process.pid,
      version: "0.1.0",
      started_at: "2026-12-04T00:00:00Z",
      role: "panel",
      pythonUtf8: process.env.PYTHONUTF8 || null,
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "runtime.json"), JSON.stringify({
    pid: process.pid,
    host: "127.0.0.1",
    port: addr.port,
    bridge_token: "spawned_bridge_token_0123456789abcdef0123456789abcdef",
    panel_token: panelToken,
    started_at: "2026-12-04T00:00:00Z",
    version: "0.1.0",
    data_dir: dataDir,
  }));
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
        );
        yield* fs.chmod(binPath, 0o755);

        const layer = SafeDataService.layer.pipe(
          Layer.provideMerge(
            ServerSettings.layerTest({
              safeData: {
                enabled: true,
                defaultTier: "L1",
                blockProtectedSpreadsheets: true,
                daemonEndpoint: "",
                daemonCommand: binPath,
                daemonDataDir: dataDir,
                daemonPort: null,
                autoStartDaemon: true,
              },
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        const health = yield* Effect.gen(function* () {
          const service = yield* SafeDataService.SafeDataService;
          return yield* service.health;
        }).pipe(Effect.provide(layer));

        expect(health.status).toBe("ok");
        expect((health as unknown as { pythonUtf8: string | null }).pythonUtf8).toBe("1");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips DocumentText extraction and .txt sidecar resolution for protected spreadsheets when safeData.enabled is true",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const documents = yield* DocumentText.DocumentText;
        const xlsxPath = path.join(config.attachmentsDir, "salary.xlsx");
        const csvPath = path.join(config.attachmentsDir, "customers.csv");
        const docxPath = path.join(config.attachmentsDir, "notes.docx");

        yield* fs.writeFileString(xlsxPath, "raw-xlsx");
        yield* fs.writeFileString(`${xlsxPath}.txt`, "pre-existing sidecar");
        yield* fs.writeFileString(csvPath, "a,b\n1,2\n");
        yield* fs.writeFileString(docxPath, "raw-docx");
        yield* fs.writeFileString(`${docxPath}.txt`, "notes text");

        expect(yield* documents.ensure(xlsxPath)).toBeUndefined();
        expect(yield* documents.ensure(csvPath)).toBeUndefined();
        expect(yield* fs.exists(`${csvPath}.txt`)).toBe(false);
        expect(yield* DocumentText.resolveExtractedTextPath(xlsxPath)).toBeUndefined();
        expect(yield* documents.ensure(docxPath)).toBe(`${docxPath}.txt`);
        expect(yield* DocumentText.resolveExtractedTextPath(docxPath)).toBe(`${docxPath}.txt`);
      }).pipe(
        Effect.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(
              ServerSettings.layerTest({
                safeData: {
                  enabled: true,
                  defaultTier: "L1",
                  blockProtectedSpreadsheets: true,
                  daemonEndpoint: "",
                  daemonCommand: "",
                  daemonDataDir: "",
                  daemonPort: null,
                  autoStartDaemon: false,
                },
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-doc-text-safedata-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
