import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NetAddress from "effect/net/NetAddress";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SafeDataProxy from "./SafeDataProxy.ts";
import * as SafeDataService from "./SafeDataService.ts";

const makeProxyFixture = Effect.fn("SafeDataProxyTest.makeProxyFixture")(function* (options: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly safeDataEnabled?: boolean;
  readonly daemonOnline?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-safedata-proxy-" });
  const panelToken = "proxy_panel_token_0123456789abcdef0123456789abcdef";
  const seenRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: string;
  }> = [];

  if (options.daemonOnline !== false) {
    const server = yield* HttpServer.HttpServer;
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.text;
        seenRequests.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body,
        });

        if (request.url === "/health") {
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
        if (request.url === "/datasets" && request.method === "POST") {
          return HttpServerResponse.text(
            JSON.stringify({
              dataset_id: "ds_1234",
              datasetId: "ds_1234",
              filename: "salary.xlsx",
              tier: "L1",
              mode: "L1",
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "set-cookie": "daemon_cookie=should_be_stripped",
              },
            },
          );
        }
        if (request.url === "/records/rec_missing/reveal" && request.method === "POST") {
          return HttpServerResponse.text(
            JSON.stringify({
              detail: { code: "record_not_found", message: "Audit record not found" },
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (request.url.startsWith("/exports/exp_1/download")) {
          return HttpServerResponse.uint8Array(new TextEncoder().encode("PK-xlsx-stream-bytes"), {
            status: 200,
            headers: {
              "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              "content-disposition": 'attachment; filename="export.xlsx"',
            },
          });
        }
        if (request.url.startsWith("/view/brw_1")) {
          return HttpServerResponse.text(
            "<!doctype html><html><body><table></table></body></html>",
            {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        }
        return HttpServerResponse.text(
          JSON.stringify({ ok: true, method: request.method, url: request.url }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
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
        bridge_token: "proxy_bridge_token_0123456789abcdef0123456789abcdef",
        panel_token: panelToken,
        started_at: "2026-12-04T00:00:00Z",
        version: "0.1.0",
        data_dir: dataDir,
      }),
    );
  }

  const session = {
    sessionId: AuthSessionId.make("test-session"),
    subject: "test-user",
    method: "bearer-access-token" as const,
    scopes: options.scopes,
  };

  const webHandler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        SafeDataProxy.layer.pipe(
          Layer.provideMerge(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateHttpRequest: () => Effect.succeed(session),
              authenticateWebSocketUpgrade: () => Effect.succeed(session),
            }),
          ),
          Layer.provideMerge(
            SafeDataService.layer.pipe(
              Layer.provideMerge(
                ServerSettings.layerTest({
                  safeData: {
                    enabled: options.safeDataEnabled ?? true,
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
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  );

  return { handler: webHandler.handler, panelToken, seenRequests };
});

const testLayer = Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest);

describe("SafeDataProxy", () => {
  it.live("enforces GET/POST-only methods, path safety, and scope checks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeProxyFixture({
          scopes: [AuthOrchestrationReadScope],
        });

        const deleteRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/safe-data/datasets/ds_1", { method: "DELETE" }),
          ),
        );
        expect(deleteRes.status).toBe(405);

        const patchRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/safe-data/datasets/ds_1/policy", { method: "PATCH" }),
          ),
        );
        expect(patchRes.status).toBe(405);

        const traversalRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/safe-data/datasets/..%2Fhealth/preview")),
        );
        expect(traversalRes.status).toBe(400);

        const unknownRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/safe-data/unknown/route")),
        );
        expect(unknownRes.status).toBe(404);

        const recordsRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/safe-data/records")),
        );
        expect(recordsRes.status).toBe(200);

        const policyForbidden = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/safe-data/datasets/ds_1/policy", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ tier: "L2" }),
            }),
          ),
        );
        expect(policyForbidden.status).toBe(403);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live(
    "proxies all GET/POST safe-data routes, strips sensitive headers, and unwraps FastAPI detail errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, panelToken, seenRequests } = yield* makeProxyFixture({
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          });

          const form = new FormData();
          form.append(
            "file",
            new File(["xlsx"], "salary.xlsx", {
              type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            }),
          );
          const uploadRes = yield* Effect.promise(() =>
            handler(
              new Request("http://localhost/api/safe-data/datasets", {
                method: "POST",
                headers: {
                  authorization: "Bearer client-t3-secret",
                  cookie: "t3_session=secret",
                  dpop: "client-dpop-proof",
                },
                body: form,
              }),
            ),
          );
          expect(uploadRes.status).toBe(200);
          expect(uploadRes.headers.get("set-cookie")).toBeNull();
          expect(yield* Effect.promise(() => uploadRes.json())).toMatchObject({
            datasetId: "ds_1234",
            mode: "L1",
          });

          const uploadSeen = seenRequests.find(
            (r) => r.url === "/datasets" && r.method === "POST",
          )!;
          expect(uploadSeen.headers.authorization).toBe(`Bearer ${panelToken}`);
          expect(uploadSeen.headers.cookie).toBeUndefined();
          expect(uploadSeen.headers.dpop).toBeUndefined();
          expect(uploadSeen.body).toContain("salary.xlsx");

          const revealMissing = yield* Effect.promise(() =>
            handler(
              new Request("http://localhost/api/safe-data/records/rec_missing/reveal", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ token: "{{PHONE_aaaaaaaaaaaa}}" }),
              }),
            ),
          );
          expect(revealMissing.status).toBe(404);
          expect(yield* Effect.promise(() => revealMissing.json())).toEqual({
            code: "record_not_found",
            message: "Audit record not found",
          });

          const downloadRes = yield* Effect.promise(() =>
            handler(
              new Request(
                "http://localhost/api/safe-data/exports/exp_1/download?ticket=tkt_abc12345&wsTicket=t3-ws-ticket",
              ),
            ),
          );
          expect(downloadRes.status).toBe(200);
          expect(yield* Effect.promise(() => downloadRes.text())).toBe("PK-xlsx-stream-bytes");
          const downloadSeen = seenRequests.find((r) =>
            r.url.startsWith("/exports/exp_1/download"),
          )!;
          expect(downloadSeen.url).toBe("/exports/exp_1/download?ticket=tkt_abc12345");

          const viewRes = yield* Effect.promise(() =>
            handler(new Request("http://localhost/api/safe-data/view/brw_1")),
          );
          expect(viewRes.status).toBe(200);
          expect(viewRes.headers.get("content-security-policy")).toBe(
            "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          );

          for (const [method, routePath, body] of [
            ["GET", "/api/safe-data/health"],
            ["GET", "/api/safe-data/datasets"],
            ["GET", "/api/safe-data/connections"],
            ["GET", "/api/safe-data/datasets/ds_1/preview?limit=10"],
            ["POST", "/api/safe-data/datasets/ds_1/policy", JSON.stringify({ tier: "L2" })],
            ["POST", "/api/safe-data/datasets/ds_1/delete", "{}"],
            ["GET", "/api/safe-data/records?source=xlsx"],
            ["GET", "/api/safe-data/records/rec_1"],
            [
              "POST",
              "/api/safe-data/records/rec_1/allow",
              JSON.stringify({ token: "{{PHONE_aaaaaaaaaaaa}}", allowed: true }),
            ],
            [
              "POST",
              "/api/safe-data/records/intercept",
              JSON.stringify({ filename: "salary.xlsx" }),
            ],
            ["GET", "/api/safe-data/stagings"],
            ["GET", "/api/safe-data/stagings/stg_1/diff?offset=0&limit=20"],
            [
              "POST",
              "/api/safe-data/stagings/stg_1/approve-commit",
              JSON.stringify({ staging_hash: "h".repeat(16) }),
            ],
            ["POST", "/api/safe-data/stagings/stg_1/discard", "{}"],
            ["POST", "/api/safe-data/exports/exp_1/ticket", "{}"],
          ] as const) {
            const res = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${routePath}`, {
                  method,
                  ...(body === undefined
                    ? {}
                    : { headers: { "content-type": "application/json" }, body }),
                }),
              ),
            );
            expect(res.status).toBe(200);
          }
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.live("fails closed with 503 when daemon is unreachable or disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offline = yield* makeProxyFixture({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          safeDataEnabled: true,
          daemonOnline: false,
        });
        const offlineRes = yield* Effect.promise(() =>
          offline.handler(
            new Request("http://localhost/api/safe-data/datasets", { method: "POST" }),
          ),
        );
        expect(offlineRes.status).toBe(503);
        expect(yield* Effect.promise(() => offlineRes.json())).toMatchObject({
          code: "safe_data_daemon_unreachable",
        });

        const disabled = yield* makeProxyFixture({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          safeDataEnabled: false,
          daemonOnline: false,
        });
        const disabledRes = yield* Effect.promise(() =>
          disabled.handler(new Request("http://localhost/api/safe-data/health")),
        );
        expect(disabledRes.status).toBe(503);
        expect(yield* Effect.promise(() => disabledRes.json())).toMatchObject({
          code: "safe_data_disabled",
        });
      }),
    ).pipe(Effect.provide(testLayer)),
  );
});
