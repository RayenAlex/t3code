import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectMemoryError,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryAccessSummary,
  type ProjectMemoryGetFrozenSnapshotResult,
  type ProjectMemoryListEntriesResult,
  type ProjectMemorySummary,
} from "@t3tools/contracts/projectMemory";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

export function blockedProjectMemorySummary(
  projectId: ProjectId,
  access: ProjectMemoryAccessSummary,
): ProjectMemorySummary {
  return {
    projectId,
    mode: "off",
    modeOrigin: "default",
    explicitOff: false,
    revision: 0,
    generation: 0,
    activeCount: 0,
    archivedCount: 0,
    categoryCounts: { DECISIONS: 0, LESSONS: 0, INDEX: 0 },
    canRestoreClear: false,
    access,
    updatedAt: null,
  };
}

export function blockedProjectMemoryListEntries(
  projectId: ProjectId,
  access: ProjectMemoryAccessSummary,
): ProjectMemoryListEntriesResult {
  return {
    projectId,
    mode: "off",
    modeOrigin: "default",
    revision: 0,
    generation: 0,
    entries: [],
    nextCursor: null,
    totalCount: 0,
    activeCount: 0,
    archivedCount: 0,
    categoryCounts: { DECISIONS: 0, LESSONS: 0, INDEX: 0 },
    truncated: false,
    access,
    updatedAt: null,
  };
}

export function blockedProjectMemoryFrozenSnapshot(
  projectId: ProjectId,
  threadId: ThreadId,
  access: ProjectMemoryAccessSummary,
): ProjectMemoryGetFrozenSnapshotResult {
  return {
    projectId,
    threadId,
    mode: "off",
    access,
    snapshot: null,
  };
}

export function isProjectMemorySourceIsolationReason(
  reason: ProjectMemoryAccessDenialReason | null,
): boolean {
  return (
    reason === "guest_share" ||
    reason === "external_webhook" ||
    reason === "link_origin" ||
    reason === "scratch_project"
  );
}

export function projectMemoryReadAccessDenied(
  projectId: ProjectId,
  reason: ProjectMemoryAccessDenialReason,
): ProjectMemoryError {
  return new ProjectMemoryError({
    code: "access_denied",
    message: `Project memory access denied (${reason}).`,
    projectId,
    denialReason: reason,
  });
}

export interface WsConnectionSecurityContext {
  readonly isDesktopLocal: boolean;
  readonly isTransportConfidential: boolean;
}

function parseIpv4Octets(address: string): readonly [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isLoopbackIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  return octets !== null && octets[0] === 127;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return isLoopbackIpv4(normalized) || normalized === "::1";
}

function isLocalOrPrivateIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (octets === null) return false;
  return (
    octets[0] === 127 ||
    octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 169 && octets[1] === 254)
  );
}

function isLocalOrPrivateIpAddress(address: string | undefined): boolean {
  if (!address) return false;
  const trimmed = address.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const withoutZone = unwrapped.includes("%")
    ? unwrapped.slice(0, unwrapped.indexOf("%"))
    : unwrapped;
  const ipv4Candidate = withoutZone.startsWith("::ffff:")
    ? withoutZone.slice("::ffff:".length)
    : withoutZone;
  if (isLocalOrPrivateIpv4(ipv4Candidate)) return true;
  if (withoutZone === "::1") return true;
  if (!withoutZone.includes(":")) return false;
  const firstHextetToken = withoutZone.split(":", 1)[0] ?? "";
  if (!/^[\da-f]{1,4}$/.test(firstHextetToken)) return false;
  const firstHextet = Number.parseInt(firstHextetToken, 16);
  return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
}

function extractHostnameFromHostHeader(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    return closing > 1 ? trimmed.slice(1, closing) : trimmed;
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    return trimmed.slice(0, trimmed.indexOf(":"));
  }
  return trimmed;
}

function isLoopbackHostOrHostname(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "localhost" || isLoopbackAddress(normalized);
}

function isLoopbackHostHeader(request: HttpServerRequest.HttpServerRequest): boolean {
  const rawHost = request.headers.host;
  if (typeof rawHost !== "string" || rawHost.trim().length === 0) return false;
  return isLoopbackHostOrHostname(extractHostnameFromHostHeader(rawHost));
}

function isPrivateOrLoopbackHostHeader(request: HttpServerRequest.HttpServerRequest): boolean {
  const rawHost = request.headers.host;
  if (typeof rawHost !== "string" || rawHost.trim().length === 0) return false;
  const hostname = extractHostnameFromHostHeader(rawHost);
  return isLoopbackHostOrHostname(hostname) || isLocalOrPrivateIpAddress(hostname);
}

function isSafeLoopbackOriginOrAbsent(request: HttpServerRequest.HttpServerRequest): boolean {
  const rawOrigin = request.headers.origin;
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) return true;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "https:" || parsed.protocol === "file:" || parsed.protocol === "app:") {
      return true;
    }
    if (parsed.protocol !== "http:") return false;
    return isLoopbackHostOrHostname(parsed.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

function isSafePrivateOrLoopbackOriginOrAbsent(
  request: HttpServerRequest.HttpServerRequest,
): boolean {
  const rawOrigin = request.headers.origin;
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) return true;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "https:" || parsed.protocol === "file:" || parsed.protocol === "app:") {
      return true;
    }
    if (parsed.protocol !== "http:") return false;
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    return isLoopbackHostOrHostname(hostname) || isLocalOrPrivateIpAddress(hostname);
  } catch {
    return false;
  }
}

function isHttpsOriginOrAbsent(request: HttpServerRequest.HttpServerRequest): boolean {
  const rawOrigin = request.headers.origin;
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) return true;
  try {
    return new URL(rawOrigin).protocol === "https:";
  } catch {
    return false;
  }
}

function readTrimmedHeader(
  request: HttpServerRequest.HttpServerRequest,
  name: string,
): string | null {
  const raw = request.headers[name];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTailscaleCgnatIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  return octets !== null && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isTailscaleIpAddress(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.includes(",")) return false;
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const ipv4 = unwrapped.startsWith("::ffff:") ? unwrapped.slice("::ffff:".length) : unwrapped;
  if (isTailscaleCgnatIpv4(ipv4)) return true;
  return unwrapped.startsWith("fd7a:115c:a1e0:");
}

function normalizeHostAuthority(
  rawHost: string,
): { readonly hostname: string; readonly port: string } | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.includes(",") || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    return {
      hostname: parsed.hostname.replace(/\.$/, ""),
      port: parsed.port || "443",
    };
  } catch {
    return null;
  }
}

function isValidTailscaleServeHost(
  requestHost: string | null,
  expectedServeHost: string | undefined,
): boolean {
  if (!requestHost) return false;
  const parsed = normalizeHostAuthority(requestHost);
  if (
    !parsed ||
    !parsed.hostname.endsWith(".ts.net") ||
    parsed.hostname.length <= ".ts.net".length
  ) {
    return false;
  }
  if (!expectedServeHost) {
    return true;
  }
  const expected = normalizeHostAuthority(expectedServeHost);
  if (!expected) return false;
  return parsed.hostname === expected.hostname && parsed.port === expected.port;
}

export function extractTailscaleServeHostFromDirectEndpoints(
  endpoints: ReadonlyArray<ServerDirectEndpoint>,
): string | undefined {
  for (const entry of endpoints) {
    if (entry.kind !== "tailnet") continue;
    try {
      const parsed = new URL(entry.httpBaseUrl);
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (
        parsed.protocol === "https:" &&
        hostname.endsWith(".ts.net") &&
        hostname.length > ".ts.net".length
      ) {
        return parsed.host.toLowerCase();
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function isCloudflareHttpsVisitor(rawCfVisitor: string | null): boolean {
  if (!rawCfVisitor) return true;
  try {
    const parsed = JSON.parse(rawCfVisitor) as { readonly scheme?: unknown };
    return typeof parsed === "object" && parsed !== null && parsed.scheme === "https";
  } catch {
    return false;
  }
}

const PROXY_INDICATING_HEADER_NAMES = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-scheme",
  "x-forwarded-server",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  "x-client-ip",
  "x-original-forwarded-for",
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cdn-loop",
  "tailscale-user-login",
  "tailscale-user-name",
  "tailscale-user-profile-pic",
  "tailscale-caps",
] as const;

export function deriveConnectionSecurityContext(
  request: HttpServerRequest.HttpServerRequest,
  session: EnvironmentAuth.AuthenticatedSession,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
  options?: {
    readonly tailscaleServeEnabled?: boolean;
    readonly tailscaleServeHost?: string | undefined;
  },
): WsConnectionSecurityContext {
  const source = request.source as
    | {
        readonly remoteAddress?: string | null;
        readonly socket?: { readonly remoteAddress?: string | null; readonly encrypted?: boolean };
      }
    | undefined;
  const peer = source?.socket?.remoteAddress ?? source?.remoteAddress ?? undefined;
  const isLoopback = isLoopbackAddress(peer);
  const hasGuiDisplay =
    platform === "win32" ||
    platform === "darwin" ||
    Boolean(hostEnv.DISPLAY || hostEnv.WAYLAND_DISPLAY);

  const hasProxyHeaders = PROXY_INDICATING_HEADER_NAMES.some(
    (name) => readTrimmedHeader(request, name) !== null,
  );
  const hasLocalEndpointHeaders =
    isLoopbackHostHeader(request) && isSafeLoopbackOriginOrAbsent(request);
  const isDirectTls = request.protocol === "https" || Boolean(source?.socket?.encrypted);
  const isDirectLoopback = isLoopback && !hasProxyHeaders && hasLocalEndpointHeaders;
  const isDirectDesktopBootstrap =
    session.subject === "desktop-bootstrap" &&
    !hasProxyHeaders &&
    isLocalOrPrivateIpAddress(peer) &&
    isPrivateOrLoopbackHostHeader(request) &&
    isSafePrivateOrLoopbackOriginOrAbsent(request);

  const isDesktopLocal =
    (isDirectLoopback || isDirectDesktopBootstrap) &&
    session.subject !== EnvironmentAuth.CLOUD_CONNECT_SUBJECT &&
    hasGuiDisplay;

  const rawForwardedProto = readTrimmedHeader(request, "x-forwarded-proto");
  const isSingleHopHttpsForwardedProto = rawForwardedProto?.toLowerCase() === "https";
  const rawForwardedFor = readTrimmedHeader(request, "x-forwarded-for");
  const rawForwarded = readTrimmedHeader(request, "forwarded");
  const rawVia = readTrimmedHeader(request, "via");
  const rawCfRay = readTrimmedHeader(request, "cf-ray");
  const rawCfConnectingIp = readTrimmedHeader(request, "cf-connecting-ip");
  const rawCfVisitor = readTrimmedHeader(request, "cf-visitor");
  const effectiveForwardedHost =
    readTrimmedHeader(request, "x-forwarded-host") ?? readTrimmedHeader(request, "host");

  const isTrustedTailscaleServeProxy =
    options?.tailscaleServeEnabled === true &&
    isLoopback &&
    isSingleHopHttpsForwardedProto &&
    rawForwarded === null &&
    rawVia === null &&
    rawCfRay === null &&
    rawCfConnectingIp === null &&
    rawCfVisitor === null &&
    rawForwardedFor !== null &&
    isTailscaleIpAddress(rawForwardedFor) &&
    isValidTailscaleServeHost(effectiveForwardedHost, options.tailscaleServeHost) &&
    isHttpsOriginOrAbsent(request);

  const isTrustedCloudTunnelProxy =
    session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT &&
    isLoopback &&
    isSingleHopHttpsForwardedProto &&
    rawCfRay !== null &&
    rawCfConnectingIp !== null &&
    isCloudflareHttpsVisitor(rawCfVisitor) &&
    isHttpsOriginOrAbsent(request);

  const isTransportConfidential =
    isDirectTls ||
    isDirectLoopback ||
    isDirectDesktopBootstrap ||
    isTrustedTailscaleServeProxy ||
    isTrustedCloudTunnelProxy;
  return { isDesktopLocal, isTransportConfidential };
}

export function withoutClientPartnerPurpose(
  command: OrchestrationV2Command,
): OrchestrationV2Command;
export function withoutClientPartnerPurpose(
  command: OrchestrationV2ServerCommand,
): OrchestrationV2ServerCommand;
export function withoutClientPartnerPurpose(
  command: OrchestrationV2ServerCommand,
): OrchestrationV2ServerCommand {
  if (
    command.type !== "delegated_task.request" &&
    command.type !== "delegated_task.remote.request"
  ) {
    return command;
  }
  const { partnerPurpose, ...rest } = command;
  return partnerPurpose === undefined ? command : rest;
}
