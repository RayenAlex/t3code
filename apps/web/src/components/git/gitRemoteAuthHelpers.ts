import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  GitCommandError,
  GitRemoteAuthMetadata,
  GitRemoteAuthPermitError,
  GitRemoteAuthProviderHint,
} from "@t3tools/contracts";
import { normalizeHostname } from "@t3tools/shared/hostClassification";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

export type GitRemoteAuthViewMode =
  | "http_credentials"
  | "https_token"
  | "ssh_publickey_denied"
  | "ssh_host_unknown"
  | "ssh_host_changed"
  | "protected_branch"
  | "permission_denied";

function unwrapTaggedError<T extends { readonly _tag: string }>(
  error: unknown,
  tag: T["_tag"],
): T | null {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && typeof current === "object") {
    if (visited.has(current)) return null;
    visited.add(current);
    const candidate = current as {
      readonly _tag?: unknown;
      readonly gitError?: unknown;
      readonly cause?: unknown;
    };
    if (candidate._tag === tag) {
      return current as T;
    }
    if (
      tag === "GitCommandError" &&
      candidate._tag === "VcsActionRemoteFailureError" &&
      candidate.gitError !== undefined &&
      candidate.gitError !== null
    ) {
      return unwrapTaggedError<T>(candidate.gitError, tag);
    }
    if ("cause" in candidate) {
      current = candidate.cause;
      continue;
    }
    return null;
  }
  return null;
}

function extractGitCommandErrorFromError(error: unknown): GitCommandError | null {
  return unwrapTaggedError<GitCommandError>(error, "GitCommandError");
}

export function extractGitCommandErrorFromCause(
  cause: Cause.Cause<unknown>,
): GitCommandError | null {
  return extractGitCommandErrorFromError(Cause.squash(cause));
}

function extractGitRemoteAuthPermitErrorFromError(error: unknown): GitRemoteAuthPermitError | null {
  return unwrapTaggedError<GitRemoteAuthPermitError>(error, "GitRemoteAuthPermitError");
}

export function extractGitRemoteAuthPermitErrorFromCause(
  cause: Cause.Cause<unknown>,
): GitRemoteAuthPermitError | null {
  return extractGitRemoteAuthPermitErrorFromError(Cause.squash(cause));
}

export function resolveRemoteAuthViewMode(
  remoteAuth: GitRemoteAuthMetadata,
  switchingAccount: boolean,
): GitRemoteAuthViewMode {
  if (switchingAccount && (remoteAuth.transport === "http" || remoteAuth.transport === "https")) {
    return remoteAuth.transport === "https" &&
      (remoteAuth.providerHint !== "generic" || remoteAuth.subReason === "token_invalid")
      ? "https_token"
      : "http_credentials";
  }

  switch (remoteAuth.subReason) {
    case "token_invalid":
      return "https_token";
    case "http_credentials_required":
      return "http_credentials";
    case "ssh_publickey_denied":
      return "ssh_publickey_denied";
    case "host_key_unknown":
      return "ssh_host_unknown";
    case "host_key_changed":
      return "ssh_host_changed";
    case "protected_branch":
      return "protected_branch";
    case "permission_denied":
      return "permission_denied";
  }
}

function isLoopbackHostnameForTransport(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (normalized.startsWith("127.") && /^127(?:\.\d{1,3}){3}$/.test(normalized))
  );
}

export function isConfidentialRemoteAuthTransport(prepared: PreparedConnection | null): boolean {
  if (prepared !== null) {
    if (prepared.target._tag === "RelayConnectionTarget") {
      return true;
    }
    if (
      prepared.target._tag === "BearerConnectionTarget" &&
      prepared.target.connectionId.startsWith("local:")
    ) {
      return true;
    }
    try {
      const url = new URL(prepared.socketUrl);
      if (url.protocol === "wss:" || url.protocol === "https:") {
        return true;
      }
      if (url.protocol === "ws:" || url.protocol === "http:") {
        return isLoopbackHostnameForTransport(url.hostname);
      }
      return false;
    } catch {
      return false;
    }
  }
  if (typeof window === "undefined") {
    return false;
  }
  if (window.location.protocol === "https:") {
    return true;
  }
  return (
    window.location.protocol === "http:" && isLoopbackHostnameForTransport(window.location.hostname)
  );
}

export function providerDisplayLabel(hint: GitRemoteAuthProviderHint): string | null {
  switch (hint) {
    case "github":
      return "GitHub";
    case "gitlab":
      return "GitLab";
    case "gitee":
      return m(msg("Gitee"));
    case "bitbucket":
      return "Bitbucket";
    case "azure":
      return "Azure DevOps";
    case "generic":
      return null;
  }
}
