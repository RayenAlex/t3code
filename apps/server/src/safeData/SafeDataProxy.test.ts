// @effect-diagnostics nodeBuiltinImport:off -- proxy integration test runs a local loopback HTTP stub server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SafeDataProxy from "./SafeDataProxy.ts";
import * as SafeDataService from "./SafeDataService.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

async function makeProxyFixture(options: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly safeDataEnabled?: boolean;
  readonly daemonOnline?: boolean;
}) {
  const dataDir = NodeFS.mkdtempSync(NodePath.join("/tmp", "t3-safedata-proxy-"));
  disposers.push(async () => {
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });
  const panelToken = "proxy_panel_token_0123456789abcdef0123456789abcdef";
  const seenRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: NodeHttp.IncomingHttpHeaders;
    readonly body: string;
  }> = [];

  if (options.daemonOnline !== false) {
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seenRequests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body,
        });

        if (req.url === "/health") {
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
        if (req.url === "/datasets" && req.method === "POST") {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": "daemon_cookie=should_be_stripped",
          });
          res.end(
            JSON.stringify({
              dataset_id: "ds_1234",
              datasetId: "ds_1234",
              filename: "salary.xlsx",
              tier: "L1",
              mode: "L1",
            }),
          );
          return;
        }
        if (req.url === "/records/rec_missing/reveal" && req.method === "POST") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              detail: { code: "record_not_found", message: "Audit record not found" },
            }),
          );
          return;
        }
        if (req.url?.startsWith("/exports/exp_1/download")) {
          res.writeHead(200, {
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": 'attachment; filename="export.xlsx"',
          });
          res.end(Buffer.from("PK-xlsx-stream-bytes"));
          return;
        }
        if (req.url?.startsWith("/view/brw_1")) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body><table></table></body></html>");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    disposers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    NodeFS.writeFileSync(
      NodePath.join(dataDir, "runtime.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: addr.port,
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

  const { handler, dispose } = HttpRouter.toWebHandler(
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
  );
  disposers.push(dispose);
  return { handler, panelToken, seenRequests };
}

describe("SafeDataProxy", () => {
  it("enforces GET/POST-only methods, path safety, and scope checks", async () => {
    const { handler } = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope],
    });

    const deleteRes = await handler(
      new Request("http://localhost/api/safe-data/datasets/ds_1", { method: "DELETE" }),
    );
    expect(deleteRes.status).toBe(405);

    const patchRes = await handler(
      new Request("http://localhost/api/safe-data/datasets/ds_1/policy", { method: "PATCH" }),
    );
    expect(patchRes.status).toBe(405);

    const traversalRes = await handler(
      new Request("http://localhost/api/safe-data/datasets/..%2Fhealth/preview"),
    );
    expect(traversalRes.status).toBe(400);

    const unknownRes = await handler(new Request("http://localhost/api/safe-data/unknown/route"));
    expect(unknownRes.status).toBe(404);

    // GET succeeds with read scope, POST fails with 403 without operate scope.
    const recordsRes = await handler(new Request("http://localhost/api/safe-data/records"));
    expect(recordsRes.status).toBe(200);

    const policyForbidden = await handler(
      new Request("http://localhost/api/safe-data/datasets/ds_1/policy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tier: "L2" }),
      }),
    );
    expect(policyForbidden.status).toBe(403);
  });

  it("proxies all GET/POST safe-data routes, strips sensitive headers, and unwraps FastAPI detail errors", async () => {
    const { handler, panelToken, seenRequests } = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });

    const form = new FormData();
    form.append(
      "file",
      new File(["xlsx"], "salary.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    const uploadRes = await handler(
      new Request("http://localhost/api/safe-data/datasets", {
        method: "POST",
        headers: {
          authorization: "Bearer client-t3-secret",
          cookie: "t3_session=secret",
          dpop: "client-dpop-proof",
        },
        body: form,
      }),
    );
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.headers.get("set-cookie")).toBeNull();
    expect(await uploadRes.json()).toMatchObject({ datasetId: "ds_1234", mode: "L1" });

    const uploadSeen = seenRequests.find((r) => r.url === "/datasets" && r.method === "POST")!;
    expect(uploadSeen.headers.authorization).toBe(`Bearer ${panelToken}`);
    expect(uploadSeen.headers.cookie).toBeUndefined();
    expect(uploadSeen.headers.dpop).toBeUndefined();
    expect(uploadSeen.body).toContain("salary.xlsx");

    // Unwraps FastAPI {"detail": {"code", "message"}} into flat SafeDataErrorPayload.
    const revealMissing = await handler(
      new Request("http://localhost/api/safe-data/records/rec_missing/reveal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "{{PHONE_aaaaaaaaaaaa}}" }),
      }),
    );
    expect(revealMissing.status).toBe(404);
    expect(await revealMissing.json()).toEqual({
      code: "record_not_found",
      message: "Audit record not found",
    });

    // Streams .xlsx export download while stripping wsTicket from upstream query.
    const downloadRes = await handler(
      new Request(
        "http://localhost/api/safe-data/exports/exp_1/download?ticket=tkt_abc12345&wsTicket=t3-ws-ticket",
      ),
    );
    expect(downloadRes.status).toBe(200);
    expect(await downloadRes.text()).toBe("PK-xlsx-stream-bytes");
    const downloadSeen = seenRequests.find((r) => r.url.startsWith("/exports/exp_1/download"))!;
    expect(downloadSeen.url).toBe("/exports/exp_1/download?ticket=tkt_abc12345");

    // Sets sandbox CSP on browse HTML views.
    const viewRes = await handler(new Request("http://localhost/api/safe-data/view/brw_1"));
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    );

    // Covers remaining GET/POST routes.
    for (const [method, path, body] of [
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
      ["POST", "/api/safe-data/records/intercept", JSON.stringify({ filename: "salary.xlsx" })],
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
      const res = await handler(
        new Request(`http://localhost${path}`, {
          method,
          ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body }),
        }),
      );
      expect(res.status).toBe(200);
    }
  });

  it("fails closed with 503 when daemon is unreachable or disabled", async () => {
    const offline = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      safeDataEnabled: true,
      daemonOnline: false,
    });
    const offlineRes = await offline.handler(
      new Request("http://localhost/api/safe-data/datasets", { method: "POST" }),
    );
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({ code: "safe_data_daemon_unreachable" });

    const disabled = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      safeDataEnabled: false,
      daemonOnline: false,
    });
    const disabledRes = await disabled.handler(
      new Request("http://localhost/api/safe-data/health"),
    );
    expect(disabledRes.status).toBe(503);
    expect(await disabledRes.json()).toMatchObject({ code: "safe_data_disabled" });
  });
});
