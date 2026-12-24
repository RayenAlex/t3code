import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { SAFE_DATA_ROUTE_PREFIX } from "@t3tools/contracts/safeData";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  authenticateMediaRequest,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as SafeDataService from "./SafeDataService.ts";

const ALLOWED_GET_PATHS: ReadonlyArray<RegExp> = [
  /^\/health$/,
  /^\/datasets$/,
  /^\/connections$/,
  /^\/datasets\/[^/]+\/preview$/,
  /^\/records$/,
  /^\/records\/[^/]+$/,
  /^\/stagings$/,
  /^\/stagings\/[^/]+\/diff$/,
  /^\/exports\/[^/]+\/download$/,
  /^\/view\/[^/]+$/,
];

const ALLOWED_POST_PATHS: ReadonlyArray<RegExp> = [
  /^\/datasets$/,
  /^\/datasets\/[^/]+\/policy$/,
  /^\/datasets\/[^/]+\/delete$/,
  /^\/records\/[^/]+\/reveal$/,
  /^\/records\/[^/]+\/allow$/,
  /^\/records\/intercept$/,
  /^\/stagings\/[^/]+\/approve-commit$/,
  /^\/stagings\/[^/]+\/discard$/,
  /^\/exports\/[^/]+\/ticket$/,
  /^\/connections$/,
  /^\/connections\/test$/,
  /^\/connections\/[^/]+\/delete$/,
];

const MEDIA_GET_PATHS: ReadonlyArray<RegExp> = [/^\/exports\/[^/]+\/download$/, /^\/view\/[^/]+$/];

const CONNECTIONS_WRITE_PATH = /^\/connections(?:\/|$)/;

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
  "dpop",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

function hasSafePathSegments(subPath: string): boolean {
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

function forwardHeaders(request: HttpServerRequest.HttpServerRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  return headers;
}

const errorJson = (status: number, code: string, message: string) =>
  HttpServerResponse.json(
    { code, message },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );

const mapSafeDataServiceError = (error: SafeDataService.SafeDataServiceError) => {
  switch (error._tag) {
    case "SafeDataDisabledError":
      return errorJson(503, "safe_data_disabled", error.message);
    case "SafeDataDaemonUnavailableError":
      return errorJson(503, "safe_data_daemon_unreachable", error.message);
    case "SafeDataProxyError":
      return errorJson(502, error.reason, error.message);
  }
};

const authenticateSafeDataRequest = Effect.fnUntraced(function* (
  method: "GET" | "POST",
  subPath: string,
) {
  const requiredScope =
    method === "GET"
      ? AuthOrchestrationReadScope
      : CONNECTIONS_WRITE_PATH.test(subPath)
        ? AuthSettingsWriteScope
        : AuthOrchestrationOperateScope;
  if (method === "GET" && MEDIA_GET_PATHS.some((pattern) => pattern.test(subPath))) {
    return yield* authenticateMediaRequest(requiredScope);
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  return session;
});

const REQUEST_LOCATION_KINDS = new Set(["body", "header", "cookie", "path", "query"]);

function describeUpstreamValidationErrors(detail: ReadonlyArray<unknown>): string | null {
  const messages: Array<string> = [];
  for (const entry of detail) {
    if (entry === null || typeof entry !== "object") continue;
    const { loc, msg } = entry as { readonly loc?: unknown; readonly msg?: unknown };
    if (typeof msg !== "string") continue;
    const field = Array.isArray(loc)
      ? loc
          .slice(REQUEST_LOCATION_KINDS.has(String(loc[0])) ? 1 : 0)
          .map(String)
          .join(".")
      : "";
    messages.push(field === "" ? msg : `${field}: ${msg}`);
  }
  return messages.length > 0 ? messages.join("; ") : null;
}

function normalizeUpstreamErrorPayload(
  status: number,
  rawText: string,
): { readonly code: string; readonly message: string } {
  const fallbackCode = `daemon_http_${status}`;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const inner = record.detail !== undefined ? record.detail : record;
      if (typeof inner === "string") {
        return { code: fallbackCode, message: inner };
      }
      if (Array.isArray(inner)) {
        const validation = describeUpstreamValidationErrors(inner);
        return {
          code: fallbackCode,
          message: validation ?? (rawText || `Daemon returned HTTP ${status}.`),
        };
      }
      if (inner && typeof inner === "object") {
        const innerRecord = inner as Record<string, unknown>;
        const code = typeof innerRecord.code === "string" ? innerRecord.code : fallbackCode;
        const message =
          typeof innerRecord.message === "string"
            ? innerRecord.message
            : typeof record.message === "string"
              ? record.message
              : rawText;
        return { code, message };
      }
    }
  } catch {
    return { code: fallbackCode, message: rawText || `Daemon returned HTTP ${status}.` };
  }
  return { code: fallbackCode, message: rawText || `Daemon returned HTTP ${status}.` };
}

const safeDataProxyHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return yield* errorJson(400, "invalid_request", "Malformed request URL.");
  }

  const rawSubPath = url.value.pathname.slice(SAFE_DATA_ROUTE_PREFIX.length) || "/";
  if (!hasSafePathSegments(rawSubPath)) {
    return yield* errorJson(400, "invalid_path", "Invalid Safe Data resource path.");
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return yield* errorJson(
      405,
      "method_not_allowed",
      "Only GET and POST methods are allowed on /api/safe-data/*.",
    );
  }
  const method = request.method;
  const allowedPatterns = method === "GET" ? ALLOWED_GET_PATHS : ALLOWED_POST_PATHS;
  const anyMethodPatterns = [...ALLOWED_GET_PATHS, ...ALLOWED_POST_PATHS];
  if (!allowedPatterns.some((pattern) => pattern.test(rawSubPath))) {
    if (anyMethodPatterns.some((pattern) => pattern.test(rawSubPath))) {
      return yield* errorJson(405, "method_not_allowed", "HTTP method not allowed for this route.");
    }
    return yield* errorJson(404, "not_found", "Unknown Safe Data route.");
  }

  yield* authenticateSafeDataRequest(method, rawSubPath);

  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete("wsTicket");
  upstreamSearch.delete("dpop");
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";

  const safeDataService = yield* SafeDataService.SafeDataService;
  const bodyPull = method === "POST" ? yield* Stream.toPull(request.stream) : undefined;
  const proxied = yield* safeDataService.forward({
    method,
    upstreamPath: rawSubPath,
    search,
    headers: forwardHeaders(request),
    ...(bodyPull === undefined ? {} : { bodyStream: Stream.fromPull(Effect.succeed(bodyPull)) }),
  });

  const responseHeaders: Record<string, string> = { ...proxied.headers };
  const isHtmlBrowseView =
    /^\/view\/[^/]+$/.test(rawSubPath) &&
    (responseHeaders["content-type"] ?? "").toLowerCase().includes("text/html");
  responseHeaders["content-security-policy"] = isHtmlBrowseView
    ? "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    : "default-src 'none'; sandbox";

  if (
    proxied.status >= 400 &&
    (responseHeaders["content-type"] ?? "").toLowerCase().includes("application/json")
  ) {
    const chunks = yield* proxied.body.pipe(Stream.runCollect);
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const normalized = normalizeUpstreamErrorPayload(
      proxied.status,
      new TextDecoder().decode(merged),
    );
    return yield* HttpServerResponse.json(normalized, {
      status: proxied.status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  }

  return HttpServerResponse.stream(proxied.body.pipe(Stream.orDie), {
    status: proxied.status,
    headers: responseHeaders,
    ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
  });
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    SafeDataDisabledError: mapSafeDataServiceError,
    SafeDataDaemonUnavailableError: mapSafeDataServiceError,
    SafeDataProxyError: mapSafeDataServiceError,
  }),
);

export const layer = HttpRouter.add("*", `${SAFE_DATA_ROUTE_PREFIX}/*`, safeDataProxyHandler);
