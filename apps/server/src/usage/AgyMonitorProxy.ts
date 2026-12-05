import {
  AGY_MONITOR_PROXY_PREFIX,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  agyMonitorProxyBasePath,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as SessionStore from "../auth/SessionStore.ts";
import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as AgyMonitorService from "./AgyMonitorService.ts";

const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
  "clear-site-data",
  "x-frame-options",
  "content-security-policy",
]);

const ALLOWED_FORWARD_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "cache-control",
  "if-none-match",
  "if-modified-since",
] as const;

const ALLOWED_STATIC_PATHS = new Set([
  "/",
  "/index.html",
  "/preload.js",
  "/app.js",
  "/styles.css",
  "/favicon.ico",
]);

function errorJson(status: number, code: string, message: string) {
  return HttpServerResponse.json(
    { code, message },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
}

function hasSafePathSegments(subPath: string): boolean {
  if (subPath === "/") return true;
  const segments = subPath.split("/").slice(1);
  return segments.every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    try {
      const decoded = decodeURIComponent(segment);
      return (
        decoded.length > 0 &&
        decoded !== "." &&
        decoded !== ".." &&
        !decoded.includes("/") &&
        !decoded.includes("\\") &&
        !decoded.includes("\0")
      );
    } catch {
      return false;
    }
  });
}

function parseProxyTarget(pathname: string): {
  readonly port: number;
  readonly subPath: string;
  readonly needsTrailingSlashRedirect: boolean;
} | null {
  const suffix = pathname.slice(AGY_MONITOR_PROXY_PREFIX.length);
  const match = /^\/(\d{1,5})(\/.*)?$/.exec(suffix);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const subPath = match[2] ?? "";
  if (subPath === "") {
    return { port, subPath: "/", needsTrailingSlashRedirect: true };
  }
  if (!hasSafePathSegments(subPath)) return null;
  return { port, subPath, needsTrailingSlashRedirect: false };
}

function isAllowedRoute(method: string, subPath: string): boolean {
  const isApi = /^\/api(?:\/[^/]+)+$/.test(subPath);
  if (method === "GET" || method === "HEAD") {
    return ALLOWED_STATIC_PATHS.has(subPath) || isApi;
  }
  if (method === "POST") {
    return isApi;
  }
  return false;
}

function withWsTicket(rawAssetRef: string, wsTicket: string | null): string {
  if (!wsTicket) return rawAssetRef;
  const separator = rawAssetRef.includes("?") ? "&" : "?";
  return `${rawAssetRef}${separator}wsTicket=${encodeURIComponent(wsTicket)}`;
}

function rewriteIndexHtml(html: string, basePath: string, wsTicket: string | null): string {
  const withRelativeAssets = html.replaceAll(
    /\b(href|src)=["']\/(styles\.css|preload\.js|app\.js)([^"']*)["']/g,
    (_match, attr: string, asset: string, query: string) =>
      `${attr}="${withWsTicket(`./${asset}${query}`, wsTicket)}"`,
  );
  const baseTag = `<base href="${basePath}/">`;
  if (withRelativeAssets.includes("<head>")) {
    return withRelativeAssets.replace("<head>", `<head>\n  ${baseTag}`);
  }
  return `${baseTag}\n${withRelativeAssets}`;
}

function buildPreloadShim(basePath: string, upstreamBody: string): string {
  const bootstrap = `(() => {
  const base = ${JSON.stringify(basePath)};
  const ticket = new URLSearchParams(window.location.search).get("wsTicket");
  const rewriteUrl = (raw) => {
    const url = new URL(base + raw, window.location.href);
    if (ticket && !url.searchParams.has("wsTicket")) {
      url.searchParams.set("wsTicket", ticket);
    }
    return url.toString();
  };
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" && input.startsWith("/api/")) {
      return origFetch(rewriteUrl(input), init);
    }
    if (input instanceof URL && input.origin === window.location.origin && input.pathname.startsWith("/api/")) {
      return origFetch(rewriteUrl(input.pathname + input.search), init);
    }
    return origFetch(input, init);
  };
})();
`;
  return `${bootstrap}${upstreamBody}`;
}

function forwardRequestHeaders(
  request: HttpServerRequest.HttpServerRequest,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ALLOWED_FORWARD_HEADERS) {
    const value = request.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

function filterResponseHeaders(
  upstreamHeaders: Record<string, string | undefined>,
  keepLength: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(upstreamHeaders)) {
    const lower = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  if (keepLength && upstreamHeaders["content-length"] !== undefined) {
    headers["content-length"] = upstreamHeaders["content-length"];
  }
  headers["cache-control"] = "no-store";
  headers["x-content-type-options"] = "nosniff";
  return headers;
}

const agyMonitorProxyHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return yield* errorJson(400, "invalid_request", "Malformed request URL.");
  }

  const target = parseProxyTarget(url.value.pathname);
  if (target === null) {
    return yield* errorJson(400, "invalid_target", "Invalid AGY Monitor proxy path.");
  }

  const method = request.method;
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return yield* errorJson(405, "method_not_allowed", "Method not allowed on AGY Monitor proxy.");
  }

  if (target.needsTrailingSlashRedirect && (method === "GET" || method === "HEAD")) {
    return HttpServerResponse.redirect(
      `${agyMonitorProxyBasePath(target.port)}/${url.value.search}`,
      { status: 302 },
    );
  }

  if (!isAllowedRoute(method, target.subPath)) {
    const knownOtherMethod =
      isAllowedRoute("GET", target.subPath) || isAllowedRoute("POST", target.subPath);
    return yield* knownOtherMethod
      ? errorJson(405, "method_not_allowed", "HTTP method not allowed for this route.")
      : errorJson(404, "not_found", "Unknown AGY Monitor route.");
  }

  const requiredScope = method === "POST" ? AuthTerminalOperateScope : AuthOrchestrationReadScope;
  const session = yield* authenticateMediaRequest(requiredScope);
  const sessions = yield* SessionStore.SessionStore;
  const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );

  const agyMonitor = yield* AgyMonitorService.AgyMonitorService;
  if (!(yield* agyMonitor.isRunningMonitorPort(target.port))) {
    return yield* errorJson(
      503,
      "agy_monitor_unreachable",
      `AGY Monitor is not running on port ${target.port}.`,
    );
  }

  const upstreamSearch = new URLSearchParams(url.value.search);
  const wsTicket = upstreamSearch.get("wsTicket");
  upstreamSearch.delete("wsTicket");
  upstreamSearch.delete("dpop");
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const upstreamUrl = `http://127.0.0.1:${target.port}${target.subPath}${search}`;

  if (!HttpMethod.isHttpMethod(method)) {
    return yield* errorJson(405, "method_not_allowed", "Unsupported HTTP method.");
  }

  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(forwardRequestHeaders(request)),
    method === "POST"
      ? HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        })
      : (self) => self,
  );

  const upstreamResponse = yield* httpClient
    .execute(upstreamRequest)
    .pipe(Effect.mapError(() => ({ _tag: "AgyMonitorUpstreamError" as const })));

  const basePath = agyMonitorProxyBasePath(target.port);
  const contentType = upstreamResponse.headers["content-type"] ?? "";
  const isHtmlEntry =
    method === "GET" &&
    upstreamResponse.status === 200 &&
    (target.subPath === "/" || target.subPath === "/index.html") &&
    contentType.toLowerCase().includes("text/html");
  const isPreloadScript =
    method === "GET" && upstreamResponse.status === 200 && target.subPath === "/preload.js";

  if (isHtmlEntry || isPreloadScript) {
    const rawText = yield* upstreamResponse.text.pipe(
      Effect.mapError(() => ({ _tag: "AgyMonitorUpstreamError" as const })),
    );
    const rewritten = isHtmlEntry
      ? rewriteIndexHtml(rawText, basePath, wsTicket)
      : buildPreloadShim(basePath, rawText);
    const headers = filterResponseHeaders(upstreamResponse.headers, false);
    return HttpServerResponse.text(rewritten, {
      status: upstreamResponse.status,
      headers,
      contentType: isHtmlEntry
        ? "text/html; charset=utf-8"
        : "application/javascript; charset=utf-8",
    });
  }

  const headers = filterResponseHeaders(upstreamResponse.headers, true);
  return HttpServerResponse.stream(
    upstreamResponse.stream.pipe(Stream.interruptWhen(invalidated), Stream.orDie),
    {
      status: upstreamResponse.status,
      headers,
      ...(contentType ? { contentType } : {}),
    },
  );
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    AgyMonitorUpstreamError: () =>
      errorJson(502, "agy_monitor_upstream_error", "Failed to reach local AGY Monitor."),
  }),
);

export const routeLayer = HttpRouter.add(
  "*",
  `${AGY_MONITOR_PROXY_PREFIX}/*`,
  agyMonitorProxyHandler,
);
