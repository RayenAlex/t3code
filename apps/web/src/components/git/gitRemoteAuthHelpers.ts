import type {
  GitCommandError,
  GitRemoteAuthMetadata,
  GitRemoteAuthPermitError,
  GitRemoteAuthProviderHint,
} from "@t3tools/contracts";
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
    return remoteAuth.transport === "https" && remoteAuth.providerHint !== "generic"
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
