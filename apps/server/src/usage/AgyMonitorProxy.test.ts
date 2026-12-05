// @effect-diagnostics nodeBuiltinImport:off -- proxy test runs a loopback HTTP stub mimicking AGY-Monitor host/origin checks.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as AgyMonitorProxy from "./AgyMonitorProxy.ts";
import * as AgyMonitorService from "./AgyMonitorService.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

async function makeProxyFixture(options: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly authenticated?: boolean;
  readonly monitorOnline?: boolean;
}) {
  const seenRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: NodeHttp.IncomingHttpHeaders;
    readonly body: string;
  }> = [];

  const stubServer = NodeHttp.createServer((req, res) => {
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

      // Mirror AGY-Monitor's standalone isLocalHostRequest rejection.
      const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
      if (secFetchSite === "cross-site" || req.headers.origin) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Forbidden host or origin" }));
        return;
      }

      if (req.url === "/" || req.url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!DOCTYPE html><html><head><title>AGY Monitor</title><link rel="stylesheet" href="/styles.css?v=123"><script src="/preload.js"></script></head><body><script src="/app.js?v=123"></script></body></html>`,
        );
        return;
      }
      if (req.url === "/preload.js") {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        res.end("/* standalone web mode */\n");
        return;
      }
      if (req.url?.startsWith("/api/telemetry")) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, telemetry: [] }));
        return;
      }
      if (req.url === "/api/settings" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, saved: JSON.parse(body || "{}") }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
  disposers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        stubServer.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const addr = stubServer.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

  const session = {
    sessionId: AuthSessionId.make("agy-proxy-session"),
    subject: "test-user",
    method: "browser-session-cookie" as const,
    scopes: options.scopes,
  };

  const { handler, dispose } = HttpRouter.toWebHandler(
    AgyMonitorProxy.routeLayer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            options.authenticated === false
              ? Effect.fail(
                  new EnvironmentAuth.ServerAuthInvalidCredentialError({
                    diagnostic: "missing credential",
                  }),
                )
              : Effect.succeed(session),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        }),
      ),
      Layer.provideMerge(
        Layer.mock(AgyMonitorService.AgyMonitorService)({
          isRunningMonitorPort: (port) =>
            Effect.succeed(options.monitorOnline !== false && port === addr.port),
        }),
      ),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  disposers.push(dispose);
  return { handler, port: addr.port, seenRequests };
}

describe("AgyMonitorProxy", () => {
  it("strips cross-site headers, rewrites index/preload paths, and proxies API requests", async () => {
    const { handler, port, seenRequests } = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope, AuthTerminalOperateScope],
    });

    const redirectRes = await handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${port}?wsTicket=tkt-1`),
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe(`/api/agy-monitor/ui/${port}/?wsTicket=tkt-1`);

    const htmlRes = await handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${port}/?wsTicket=tkt-1`, {
        headers: {
          "sec-fetch-site": "cross-site",
          origin: "t3://app",
          cookie: "t3_session=secret",
        },
      }),
    );
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain(`<base href="/api/agy-monitor/ui/${port}/">`);
    expect(html).toContain('href="./styles.css?v=123&wsTicket=tkt-1"');
    expect(html).toContain('src="./preload.js?wsTicket=tkt-1"');
    expect(html).toContain('src="./app.js?v=123&wsTicket=tkt-1"');
    expect(seenRequests[0]?.headers["sec-fetch-site"]).toBeUndefined();
    expect(seenRequests[0]?.headers.origin).toBeUndefined();
    expect(seenRequests[0]?.headers.cookie).toBeUndefined();

    const preloadRes = await handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${port}/preload.js?wsTicket=tkt-1`),
    );
    expect(preloadRes.status).toBe(200);
    const preload = await preloadRes.text();
    expect(preload).toContain(`/api/agy-monitor/ui/${port}`);
    expect(preload).toContain("wsTicket");

    const telemetryRes = await handler(
      new Request(
        `http://127.0.0.1:5733/api/agy-monitor/ui/${port}/api/telemetry?limit=5&wsTicket=tkt-1`,
      ),
    );
    expect(telemetryRes.status).toBe(200);
    expect(await telemetryRes.json()).toEqual({ ok: true, telemetry: [] });
    expect(seenRequests.at(-1)?.url).toBe("/api/telemetry?limit=5");

    const settingsRes = await handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${port}/api/settings?wsTicket=tkt-1`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://remote.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ refreshIntervalMs: 5000 }),
      }),
    );
    expect(settingsRes.status).toBe(200);
    expect(await settingsRes.json()).toEqual({
      ok: true,
      saved: { refreshIntervalMs: 5000 },
    });
  });

  it("enforces auth, scopes, SSRF monitor port validation, and safe path segments", async () => {
    const unauth = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope],
      authenticated: false,
    });
    const unauthRes = await unauth.handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${unauth.port}/`),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauth.seenRequests).toHaveLength(0);

    const readOnly = await makeProxyFixture({
      scopes: [AuthOrchestrationReadScope],
    });
    const forbiddenPost = await readOnly.handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${readOnly.port}/api/settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(forbiddenPost.status).toBe(403);
    expect(readOnly.seenRequests).toHaveLength(0);

    const traversal = await readOnly.handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${readOnly.port}/%2e%2e/secrets`),
    );
    expect(traversal.status).toBe(400);

    const unrelatedPort = await readOnly.handler(
      new Request(`http://127.0.0.1:5733/api/agy-monitor/ui/${readOnly.port + 1}/`),
    );
    expect(unrelatedPort.status).toBe(503);
    expect(readOnly.seenRequests).toHaveLength(0);
  });
});
