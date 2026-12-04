// @effect-diagnostics nodeBuiltinImport:off -- test spins up local loopback HTTP servers and temp node fixtures.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SafeDataService from "./SafeDataService.ts";

async function startTestDaemonServer(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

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
    Effect.gen(function* () {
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

      const missingDir = NodeFS.mkdtempSync(NodePath.join("/tmp", "t3-safedata-missing-"));
      try {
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
      } finally {
        NodeFS.rmSync(missingDir, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "discovers runtime.json, bypasses HTTP_PROXY on loopback, and refuses 3xx redirects",
    () =>
      Effect.gen(function* () {
        const dataDir = NodeFS.mkdtempSync(NodePath.join("/tmp", "t3-safedata-runtime-"));
        const panelToken = "panel_token_secret_0123456789abcdef0123456789abcdef";
        const seenAuthHeaders: Array<string | undefined> = [];
        const daemon = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startTestDaemonServer((req, res) => {
              seenAuthHeaders.push(req.headers.authorization);
              if (req.url === "/health") {
                if (req.headers.authorization !== `Bearer ${panelToken}`) {
                  res.writeHead(401, { "content-type": "application/json" });
                  res.end(JSON.stringify({ detail: "unauthorized" }));
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    status: "ok",
                    pid: process.pid,
                    version: "0.1.0",
                    started_at: "2026-12-04T00:00:00Z",
                    role: "panel",
                  }),
                );
                return;
              }
              if (req.url === "/redirect-test") {
                res.writeHead(302, { location: "http://evil.example/" });
                res.end();
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }),
          ),
          (server) => Effect.promise(() => server.close()),
        );

        try {
          NodeFS.writeFileSync(
            NodePath.join(dataDir, "runtime.json"),
            JSON.stringify({
              pid: process.pid,
              host: "127.0.0.1",
              port: daemon.port,
              bridge_token: "bridge_token_secret_0123456789abcdef0123456789abcdef",
              panel_token: panelToken,
              started_at: "2026-12-04T00:00:00Z",
              version: "0.1.0",
              data_dir: dataDir,
            }),
          );

          const layer = SafeDataService.layer.pipe(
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
                // Poison proxy variables to prove loopback bypasses HTTP_PROXY/HTTPS_PROXY.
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
        } finally {
          NodeFS.rmSync(dataDir, { recursive: true, force: true });
        }
      }),
  );

  it.live("spawns a host-owned daemon outside ACP with PYTHONUTF8=1 when missing", () =>
    Effect.gen(function* () {
      const dataDir = NodeFS.mkdtempSync(NodePath.join("/tmp", "t3-safedata-spawn-"));
      const scriptDir = NodeFS.mkdtempSync(NodePath.join("/tmp", "t3-safedata-bin-"));
      const binPath = NodePath.join(scriptDir, "fake-safe-data-daemon");
      NodeFS.writeFileSync(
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
        { mode: 0o755 },
      );

      try {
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
      } finally {
        NodeFS.rmSync(dataDir, { recursive: true, force: true });
        NodeFS.rmSync(scriptDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "skips DocumentText extraction and .txt sidecar resolution for protected spreadsheets when safeData.enabled is true",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const documents = yield* DocumentText.DocumentText;
        const xlsxPath = NodePath.join(config.attachmentsDir, "salary.xlsx");
        const csvPath = NodePath.join(config.attachmentsDir, "customers.csv");
        const docxPath = NodePath.join(config.attachmentsDir, "notes.docx");

        NodeFS.writeFileSync(xlsxPath, "raw-xlsx");
        NodeFS.writeFileSync(`${xlsxPath}.txt`, "pre-existing sidecar");
        NodeFS.writeFileSync(csvPath, "a,b\n1,2\n");
        NodeFS.writeFileSync(docxPath, "raw-docx");
        NodeFS.writeFileSync(`${docxPath}.txt`, "notes text");

        expect(yield* documents.ensure(xlsxPath)).toBeUndefined();
        expect(yield* documents.ensure(csvPath)).toBeUndefined();
        expect(NodeFS.existsSync(`${csvPath}.txt`)).toBe(false);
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
