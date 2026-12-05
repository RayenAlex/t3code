import type { OrchestrationV2ProviderFailure, ProviderDriverKind } from "@t3tools/contracts";

import { classifyCodexManagedError } from "./CodexManagedErrors.ts";

const EXPLICIT_CORRUPTED_SESSION_CODES = new Set<string>([
  "invalid_encrypted_content",
  "INVALID_THINKING_SIGNATURE",
]);

export function classifyLegacyCorruptedSessionCode(
  driver: ProviderDriverKind,
  failure: OrchestrationV2ProviderFailure,
): string | null {
  if (driver !== "codex") return null;
  const code = classifyCodexManagedError(failure.message)?.code;
  return code !== undefined && EXPLICIT_CORRUPTED_SESSION_CODES.has(code) ? code : null;
}

export function isCorruptedSessionFailure(
  driver: ProviderDriverKind,
  failure: OrchestrationV2ProviderFailure,
): boolean {
  if (failure.class !== "provider_error") return false;
  if (failure.code !== null && EXPLICIT_CORRUPTED_SESSION_CODES.has(failure.code)) {
    return true;
  }
  if (failure.retryable === true) return false;
  return classifyLegacyCorruptedSessionCode(driver, failure) !== null;
}
