import { AGY_MONITOR_PROXY_PREFIX } from "@t3tools/contracts/agyMonitor";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const SAME_ORIGIN_UI_DISABLED_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

const agyMonitorProxyDisabledHandler = Effect.fn("AgyMonitorProxy.disabled")(function* () {
  return yield* HttpServerResponse.json(
    {
      code: "agy_monitor_same_origin_ui_disabled",
      message:
        "AGY Monitor is not served on the T3 application origin. Open AGY Monitor directly on its standalone local origin.",
    },
    {
      status: 410,
      headers: SAME_ORIGIN_UI_DISABLED_HEADERS,
    },
  );
});

export const routeLayer = HttpRouter.add(
  "*",
  `${AGY_MONITOR_PROXY_PREFIX}/*`,
  agyMonitorProxyDisabledHandler(),
);
