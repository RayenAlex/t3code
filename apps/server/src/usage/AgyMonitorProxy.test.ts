import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as AgyMonitorProxy from "./AgyMonitorProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

function makeDisabledProxyHandler() {
  const { handler, dispose } = HttpRouter.toWebHandler(
    AgyMonitorProxy.routeLayer.pipe(Layer.provideMerge(NodeServices.layer)),
  );
  disposers.push(dispose);
  return handler;
}

describe("AgyMonitorProxy", () => {
  it("refuses same-origin HTML, JS, CSS, redirect, and API proxying with strict isolation headers", async () => {
    const handler = makeDisabledProxyHandler();
    const cases = [
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/?wsTicket=tkt-1"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/index.html"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/preload.js?wsTicket=tkt-1"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/app.js"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/styles.css"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/api/telemetry"),
      new Request("http://127.0.0.1:5733/api/agy-monitor/ui/8787/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    ];

    for (const req of cases) {
      const res = await handler(req);
      expect(res.status, req.url).toBe(410);
      expect(res.headers.get("location"), req.url).toBeNull();
      expect(res.headers.get("content-type"), req.url).toContain("application/json");
      expect(res.headers.get("x-content-type-options"), req.url).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), req.url).toBe("DENY");
      expect(res.headers.get("content-security-policy"), req.url).toBe(
        "default-src 'none'; sandbox",
      );
      expect(res.headers.get("cache-control"), req.url).toBe("no-store");
      expect(await res.json()).toMatchObject({
        code: "agy_monitor_same_origin_ui_disabled",
      });
    }
  });
});
