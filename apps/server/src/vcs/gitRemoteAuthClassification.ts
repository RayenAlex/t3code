import type {
  GitCommandFailureReason,
  GitRemoteAuthCategory,
  GitRemoteAuthHelperScope,
  GitRemoteAuthHelperState,
  GitRemoteAuthMetadata,
  GitRemoteAuthProviderHint,
  GitRemoteAuthSubReason,
  GitRemoteAuthTransport,
} from "@t3tools/contracts";

export interface ParsedRemoteUrl {
  readonly transport: GitRemoteAuthTransport;
  readonly host: string;
  readonly hostname: string;
  readonly port: string;
  readonly path: string;
  readonly normalizedPath: string;
  readonly urlUsername: string | null;
  readonly hasPasswordInUrl: boolean;
  readonly strippedUrl: string;
  readonly displayRemoteUrl: string;
}

export interface HostCredentialConfig {
  readonly helperState: GitRemoteAuthHelperState;
  readonly helperScope: GitRemoteAuthHelperScope;
  readonly configuredUsername: string | null;
}

export type RemoteAuthStage1Classification =
  | {
      readonly kind: "ssh_host_key_changed";
      readonly reason: GitCommandFailureReason;
      readonly category: "ssh";
      readonly subReason: "host_key_changed";
    }
  | {
      readonly kind: "ssh_host_key_unknown";
      readonly reason: GitCommandFailureReason;
      readonly category: "ssh";
      readonly subReason: "host_key_unknown";
    }
  | {
      readonly kind: "ssh_publickey_denied";
      readonly reason: GitCommandFailureReason;
      readonly category: "ssh";
      readonly subReason: "ssh_publickey_denied";
    }
  | {
      readonly kind: "protected_branch";
      readonly reason: GitCommandFailureReason;
      readonly category: "permission_denied";
      readonly subReason: "protected_branch";
    }
  | {
      readonly kind: "permission_denied";
      readonly reason: GitCommandFailureReason;
      readonly category: "permission_denied";
      readonly subReason: "permission_denied";
    }
  | {
      readonly kind: "http_auth";
      readonly reason: GitCommandFailureReason;
      readonly tokenRejected: boolean;
    };

const GIT_DIAGNOSTIC_LINE_PATTERN = /^(?:fatal|error):|^!\s|^\s+!\s/;
const SSH_TRANSPORT_REFUSAL_PATTERN =
  /Permission denied \((?:publickey|password|keyboard-interactive)|Permission denied, please try again|Host key verification failed|WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!|No (?:RSA|ED25519|ECDSA|DSA) host key is known for/i;
const NON_FAST_FORWARD_PATTERN =
  /^[ \t]*![ \t]+\[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)[\s\S]*^error: failed to push some refs/im;
const PROXY_OR_TLS_PATTERN =
  /(?:407|proxy authentication required|proxy authentication|SSL certificate problem|unable to get local issuer certificate|server certificate verification failed|x509:|tls:)/i;
const GENERIC_HOOK_DECLINED_PATTERN =
  /^[ \t]*![ \t]+\[remote rejected\][^\n]*\((?:pre-receive hook declined|update hook declined|hook declined)\)/im;
const PROTECTED_BRANCH_SIGNAL_PATTERN =
  /(?:protected branch hook declined|GH006:\s*Protected branch update failed|cannot push to protected branch|you are not allowed to (?:force )?push(?: code)? to (?:a )?protected branch|branch is protected)/i;
const PERMISSION_DENIED_403_DIAGNOSTIC_PATTERN =
  /^fatal: unable to access .+: The requested URL returned error: 403\b/im;
const PERMISSION_DENIED_SIGNAL_PATTERN =
  /(?:The requested URL returned error: 403\b|403 Forbidden|Permission to .+ denied to\b|You are not allowed to (?:push|write|access)\b|Write access to repository not granted|Insufficient permission)/i;
const HTTP_AUTH_DIAGNOSTIC_PATTERN =
  /^fatal: (?:Authentication failed|could not read Username|could not read Password|unable to access .+: The requested URL returned error: 401\b)/im;
const HTTP_EXPLICIT_TOKEN_SIGNAL_PATTERN =
  /(?:Password authentication is not available|Support for password authentication was removed|Personal Access Token|Invalid username or token|(?:invalid|expired|revoked) (?:personal )?access token)/i;
const HTTP_HOSTED_AUTH_SIGNAL_PATTERN =
  /(?:HTTP Basic: Access denied|Invalid username or (?:password|token)|Password authentication is not available|Support for password authentication was removed|Personal Access Token|401 Unauthorized)/i;
const REMOTE_ACCESS_DIAGNOSTIC_PATTERN =
  /^fatal: (?:unable to access |Could not read from remote repository|Authentication failed|could not read (?:Username|Password)|the remote end hung up unexpectedly)/im;

const KNOWN_TOKEN_PREFIX_PATTERN =
  /^(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|gldt-|gloas-|glcbt-|ATATT|xox[bp]-|sk-|AKIA|Bearer\s)/;
const PLACEHOLDER_USERNAMES = new Set([
  "x-access-token",
  "oauth2",
  "token",
  "git",
  "bearer",
  "apikey",
  "api-key",
]);

export function containsControlCharacters(value: string): boolean {
  return /[\r\n\0]/.test(value);
}

export function normalizeCredentialPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

export function normalizeCredentialHost(protocol: GitRemoteAuthTransport, host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (protocol === "http" && trimmed.endsWith(":80")) {
    return trimmed.slice(0, -3);
  }
  if (protocol === "https" && trimmed.endsWith(":443")) {
    return trimmed.slice(0, -4);
  }
  return trimmed;
}

export function isSafeSuggestedUsername(candidate: string | null | undefined): candidate is string {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return false;
  if (containsControlCharacters(trimmed)) return false;
  if (KNOWN_TOKEN_PREFIX_PATTERN.test(trimmed)) return false;
  if (PLACEHOLDER_USERNAMES.has(trimmed.toLowerCase())) return false;
  // Filter high-entropy token-like strings (long hex, base64, or mixed/alphanumeric random strings).
  if (/^[0-9a-f]{32,}$/i.test(trimmed)) return false;
  const charClasses =
    (/[a-z]/.test(trimmed) ? 1 : 0) +
    (/[A-Z]/.test(trimmed) ? 1 : 0) +
    (/[0-9]/.test(trimmed) ? 1 : 0);
  if (trimmed.length >= 20 && /^[A-Za-z0-9]+$/.test(trimmed) && charClasses >= 2) {
    return false;
  }
  if (trimmed.length >= 32 && /^[A-Za-z0-9_-]+$/.test(trimmed) && /[0-9]/.test(trimmed)) {
    return false;
  }
  if (trimmed.length >= 24 && /^[A-Za-z0-9_+/=-]+$/.test(trimmed) && charClasses >= 3) {
    return false;
  }
  return true;
}

export function detectProviderHint(hostname: string): GitRemoteAuthProviderHint {
  const host = hostname.toLowerCase();
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  if (host === "gitlab.com" || host.startsWith("gitlab.") || host.includes(".gitlab.")) {
    return "gitlab";
  }
  if (host === "gitee.com" || host.endsWith(".gitee.com")) return "gitee";
  if (host === "bitbucket.org" || host.endsWith(".bitbucket.org")) return "bitbucket";
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) return "azure";
  return "generic";
}

export function parseRemoteUrlForAuth(rawUrl: string): ParsedRemoteUrl | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;

  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (scheme !== "http" && scheme !== "https" && scheme !== "ssh") {
      return null;
    }
    if (parsed.host.length === 0) return null;

    const hasPasswordInUrl = parsed.password.length > 0;
    const rawUsername = parsed.username ? decodeURIComponentSafe(parsed.username) : null;
    const safeUsername =
      !hasPasswordInUrl && isSafeSuggestedUsername(rawUsername) ? rawUsername.trim() : null;

    const stripped = new URL(parsed.toString());
    stripped.username = "";
    stripped.password = "";
    stripped.search = "";
    stripped.hash = "";
    const strippedUrl = stripped.toString();

    const display = new URL(strippedUrl);
    display.search = "";
    display.hash = "";
    if (safeUsername !== null) {
      display.username = safeUsername;
    }
    const displayRemoteUrl = display.toString();

    const rawPath = parsed.pathname;
    return {
      transport: scheme,
      host: parsed.host,
      hostname: parsed.hostname,
      port: parsed.port,
      path: rawPath.replace(/^\/+/, ""),
      normalizedPath: normalizeCredentialPath(rawPath),
      urlUsername: safeUsername,
      hasPasswordInUrl,
      strippedUrl,
      displayRemoteUrl,
    };
  }

  // SCP-like SSH syntax: [user@]host:path (exclude Windows drive paths like C:\foo)
  const scpMatch = /^(?:([^/@:\s]+)@)?([^:/\s\\]+):([^\s]+)$/.exec(trimmed);
  if (scpMatch) {
    const [, user = "", host = "", repoPath = ""] = scpMatch;
    if (host.length <= 1) return null;
    const safeUser = isSafeSuggestedUsername(user) ? user : null;
    const displayRemoteUrl = safeUser ? `${safeUser}@${host}:${repoPath}` : `${host}:${repoPath}`;
    return {
      transport: "ssh",
      host,
      hostname: host,
      port: "",
      path: repoPath.replace(/^\/+/, ""),
      normalizedPath: normalizeCredentialPath(repoPath),
      urlUsername: safeUser,
      hasPasswordInUrl: false,
      strippedUrl: `${host}:${repoPath}`,
      displayRemoteUrl,
    };
  }

  return null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function buildSshTestCommand(parsed: ParsedRemoteUrl): string | undefined {
  if (parsed.transport !== "ssh") return undefined;
  const user = parsed.urlUsername ?? "git";
  const host = parsed.hostname;
  if (!/^[A-Za-z0-9._-]+$/.test(user) || !/^[A-Za-z0-9._:-]+$/.test(host)) {
    return undefined;
  }
  if (parsed.port.length > 0 && /^\d+$/.test(parsed.port)) {
    return `ssh -T -p ${parsed.port} ${user}@${host}`;
  }
  return `ssh -T ${user}@${host}`;
}

export function classifyRemoteAuthStage1(
  stderr: string,
  direction: "push" | "fetch",
  options?: { readonly multiPushUrl?: boolean },
): RemoteAuthStage1Classification | null {
  const lines = stderr.split(/\r?\n/);
  const gitDiagnosticLines = lines.filter((line) => GIT_DIAGNOSTIC_LINE_PATTERN.test(line));
  const nonRemoteSshLines = lines.filter(
    (line) => !/^remote:/.test(line) && SSH_TRANSPORT_REFUSAL_PATTERN.test(line),
  );

  // Require an actual Git diagnostic prefix or non-`remote:` SSH refusal line.
  if (gitDiagnosticLines.length === 0 && nonRemoteSshLines.length === 0) {
    return null;
  }

  const gitDiagnosticText = gitDiagnosticLines.join("\n");
  const nonRemoteText = lines.filter((line) => !/^remote:/.test(line)).join("\n");

  // Priority 1: Non-fast-forward push rejections keep their native classification.
  if (NON_FAST_FORWARD_PATTERN.test(nonRemoteText)) {
    return null;
  }

  // Priority 2: Low-confidence / non-credential blocks (multi-pushurl, proxy 407, TLS cert errors).
  if (options?.multiPushUrl) {
    return null;
  }
  if (PROXY_OR_TLS_PATTERN.test(gitDiagnosticText)) {
    return null;
  }

  // Priority 3: SSH host key changed / unknown / public key denied (non-`remote:` lines only).
  const sshText = nonRemoteSshLines.join("\n");
  if (sshText.length > 0) {
    if (
      /WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!|Host key for .+ has changed/i.test(sshText)
    ) {
      return {
        kind: "ssh_host_key_changed",
        reason: "host_key_unverified",
        category: "ssh",
        subReason: "host_key_changed",
      };
    }
    if (
      /Host key verification failed|No (?:RSA|ED25519|ECDSA|DSA) host key is known for|The authenticity of host .+ can't be established/i.test(
        sshText,
      )
    ) {
      return {
        kind: "ssh_host_key_unknown",
        reason: "host_key_unverified",
        category: "ssh",
        subReason: "host_key_unknown",
      };
    }
    if (
      /Permission denied \((?:publickey|keyboard-interactive)|Permission denied, please try again/i.test(
        sshText,
      )
    ) {
      return {
        kind: "ssh_publickey_denied",
        reason: "authentication_failed",
        category: "ssh",
        subReason: "ssh_publickey_denied",
      };
    }
  }

  // Priority 4: Push rejection & protected branch vs 403 permission denied.
  const hasPushRejection =
    /^[ \t]*![ \t]+\[remote rejected\]/im.test(gitDiagnosticText) ||
    /^error: failed to push some refs/im.test(gitDiagnosticText);
  const fullDiagnosticScopeText = lines.join("\n");

  if (hasPushRejection && PROTECTED_BRANCH_SIGNAL_PATTERN.test(fullDiagnosticScopeText)) {
    return {
      kind: "protected_branch",
      reason: "push_rejected_by_remote",
      category: "permission_denied",
      subReason: "protected_branch",
    };
  }

  // Explicit generic hook decline without protected-branch whitelist must stay generic.
  if (hasPushRejection && GENERIC_HOOK_DECLINED_PATTERN.test(gitDiagnosticText)) {
    return null;
  }

  const hasRemoteAccessDiagnostic = REMOTE_ACCESS_DIAGNOSTIC_PATTERN.test(gitDiagnosticText);

  if (
    PERMISSION_DENIED_403_DIAGNOSTIC_PATTERN.test(gitDiagnosticText) ||
    ((hasPushRejection || hasRemoteAccessDiagnostic) &&
      PERMISSION_DENIED_SIGNAL_PATTERN.test(fullDiagnosticScopeText))
  ) {
    return {
      kind: "permission_denied",
      reason: direction === "push" ? "push_rejected_by_remote" : "authentication_failed",
      category: "permission_denied",
      subReason: "permission_denied",
    };
  }

  // Priority 5: HTTP/HTTPS 401 or missing credentials.
  if (HTTP_AUTH_DIAGNOSTIC_PATTERN.test(gitDiagnosticText)) {
    return {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: HTTP_EXPLICIT_TOKEN_SIGNAL_PATTERN.test(fullDiagnosticScopeText),
    };
  }

  if (
    hasRemoteAccessDiagnostic &&
    !hasPushRejection &&
    HTTP_HOSTED_AUTH_SIGNAL_PATTERN.test(fullDiagnosticScopeText)
  ) {
    return {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: HTTP_EXPLICIT_TOKEN_SIGNAL_PATTERN.test(fullDiagnosticScopeText),
    };
  }

  return null;
}

function credentialSectionMatchesUrl(sectionUrl: string, targetUrl: ParsedRemoteUrl): boolean {
  const normalized = sectionUrl.trim();
  if (normalized.length === 0) return false;
  const parsedSection = parseRemoteUrlForAuth(normalized);
  if (!parsedSection) {
    // Support host-only or scheme+host patterns such as `https://github.com`
    try {
      const url = new URL(
        normalized.includes("://") ? normalized : `${targetUrl.transport}://${normalized}`,
      );
      const sectionProtocol = url.protocol.replace(/:$/, "").toLowerCase();
      if (sectionProtocol !== targetUrl.transport) return false;
      return (
        normalizeCredentialHost(targetUrl.transport, url.host) ===
        normalizeCredentialHost(targetUrl.transport, targetUrl.host)
      );
    } catch {
      return false;
    }
  }
  if (parsedSection.transport !== targetUrl.transport) return false;
  if (
    normalizeCredentialHost(targetUrl.transport, parsedSection.host) !==
    normalizeCredentialHost(targetUrl.transport, targetUrl.host)
  ) {
    return false;
  }
  if (parsedSection.normalizedPath.length === 0) return true;
  return (
    targetUrl.normalizedPath === parsedSection.normalizedPath ||
    targetUrl.normalizedPath.startsWith(`${parsedSection.normalizedPath}/`)
  );
}

const TRUSTED_KEYCHAIN_HELPER_EXECUTABLES = new Set([
  "osxkeychain",
  "git-credential-osxkeychain",
  "manager",
  "git-credential-manager",
  "manager-core",
  "git-credential-manager-core",
  "wincred",
  "git-credential-wincred",
  "libsecret",
  "git-credential-libsecret",
  "gnome-keyring",
  "git-credential-gnome-keyring",
  "kwallet",
  "git-credential-kwallet",
  "keepassxc",
  "git-credential-keepassxc",
]);

const PLAINTEXT_STORE_HELPER_EXECUTABLES = new Set([
  "store",
  "git-credential-store",
  "netrc",
  "git-credential-netrc",
]);

const SHELL_METACHARACTER_PATTERN = /[;|&`$<>()\r\n]/;
const WRAPPED_STORE_PATTERN =
  /(?:^|[\s"'/\\])(?:git-)?credential-store(?:\.exe)?(?:$|[\s"'])|\bgit(?:\.exe)?\s+(?:-[^\s]+\s+)*credential-store\b/i;

function extractHelperExecutableName(trimmed: string): string {
  const withoutBang = trimmed.startsWith("!") ? trimmed.slice(1).trimStart() : trimmed;
  let commandToken = "";
  if (withoutBang.startsWith('"')) {
    const closingQuote = withoutBang.indexOf('"', 1);
    commandToken = closingQuote > 1 ? withoutBang.slice(1, closingQuote) : withoutBang.slice(1);
  } else if (withoutBang.startsWith("'")) {
    const closingQuote = withoutBang.indexOf("'", 1);
    commandToken = closingQuote > 1 ? withoutBang.slice(1, closingQuote) : withoutBang.slice(1);
  } else {
    commandToken = withoutBang.split(/\s+/)[0] ?? "";
  }
  const basename = commandToken.split(/[/\\]/).at(-1)?.toLowerCase() ?? "";
  return basename.endsWith(".exe") ? basename.slice(0, -4) : basename;
}

function classifyHelperValue(helper: string): GitRemoteAuthHelperState {
  const trimmed = helper.trim();
  if (trimmed.length === 0) return "not_configured";
  if (trimmed.startsWith("!") || SHELL_METACHARACTER_PATTERN.test(trimmed)) {
    const executable = extractHelperExecutableName(trimmed);
    if (PLAINTEXT_STORE_HELPER_EXECUTABLES.has(executable) || WRAPPED_STORE_PATTERN.test(trimmed)) {
      return "plaintext_store";
    }
    return "untrusted_custom";
  }
  const executable = extractHelperExecutableName(trimmed);
  if (PLAINTEXT_STORE_HELPER_EXECUTABLES.has(executable)) {
    return "plaintext_store";
  }
  if (executable === "cache" || executable === "git-credential-cache") {
    return "cache_only";
  }
  if (TRUSTED_KEYCHAIN_HELPER_EXECUTABLES.has(executable)) {
    return "trusted_available";
  }
  return "untrusted_custom";
}

/**
 * Parses null-delimited `git config --list -z` output read strictly from host/system/global
 * configuration (never workspace `.git/config`).
 */
export function parseHostCredentialConfigFromNullList(
  stdout: string,
  targetUrl: ParsedRemoteUrl,
): HostCredentialConfig {
  const helpers: string[] = [];
  let useHttpPath = false;
  let configuredUsername: string | null = null;

  const records = stdout.split("\0");
  for (const record of records) {
    if (record.length === 0) continue;
    const eqIndex = record.indexOf("\n");
    const sepIndex = eqIndex >= 0 ? eqIndex : record.indexOf("=");
    if (sepIndex <= 0) continue;
    const rawKey = record.slice(0, sepIndex).trim();
    const rawValue = record.slice(sepIndex + 1);
    const lowerKey = rawKey.toLowerCase();

    if (lowerKey === "credential.helper") {
      if (rawValue.trim() === "") {
        helpers.length = 0;
      } else {
        helpers.push(rawValue.trim());
      }
      continue;
    }

    if (lowerKey === "credential.usehttppath") {
      useHttpPath = /^(?:true|yes|on|1)$/i.test(rawValue.trim());
      continue;
    }

    if (lowerKey === "credential.username") {
      if (isSafeSuggestedUsername(rawValue)) {
        configuredUsername = rawValue.trim();
      }
      continue;
    }

    if (lowerKey.startsWith("credential.")) {
      const suffixMatch = /^credential\.(.+)\.(helper|usehttppath|username)$/i.exec(rawKey);
      if (!suffixMatch) continue;
      const [, urlPattern = "", setting = ""] = suffixMatch;
      if (!credentialSectionMatchesUrl(urlPattern, targetUrl)) continue;
      const settingLower = setting.toLowerCase();
      if (settingLower === "helper") {
        if (rawValue.trim() === "") {
          helpers.length = 0;
        } else {
          helpers.push(rawValue.trim());
        }
      } else if (settingLower === "usehttppath") {
        useHttpPath = /^(?:true|yes|on|1)$/i.test(rawValue.trim());
      } else if (settingLower === "username") {
        if (isSafeSuggestedUsername(rawValue)) {
          configuredUsername = rawValue.trim();
        }
      }
    }
  }

  const helperStates = helpers.map(classifyHelperValue);
  const helperState: GitRemoteAuthHelperState =
    helperStates.length === 0
      ? "not_configured"
      : helperStates.includes("plaintext_store")
        ? "plaintext_store"
        : helperStates.includes("untrusted_custom")
          ? "untrusted_custom"
          : helperStates.includes("trusted_available")
            ? "trusted_available"
            : "cache_only";
  return {
    helperState,
    helperScope: useHttpPath ? "path" : "host",
    configuredUsername,
  };
}

export function buildSanitizedRemoteAuthMetadata(input: {
  readonly stage1: RemoteAuthStage1Classification;
  readonly parsedUrl: ParsedRemoteUrl;
  readonly hostConfig: HostCredentialConfig;
  readonly remoteName?: string;
  readonly previousAttemptFailed?: boolean;
  readonly sshPublicKeyPath?: string;
  readonly sshPublicKey?: string;
}): GitRemoteAuthMetadata | null {
  const { stage1, parsedUrl, hostConfig } = input;
  const providerHint = detectProviderHint(parsedUrl.hostname);
  const suggestedUsername = parsedUrl.urlUsername ?? hostConfig.configuredUsername ?? undefined;
  const sshTestCommand = buildSshTestCommand(parsedUrl);

  if (
    stage1.kind === "ssh_host_key_changed" ||
    stage1.kind === "ssh_host_key_unknown" ||
    stage1.kind === "ssh_publickey_denied"
  ) {
    return {
      category: "ssh",
      subReason: stage1.subReason,
      transport: "ssh",
      host: parsedUrl.host,
      displayRemoteUrl: parsedUrl.displayRemoteUrl,
      providerHint,
      isPlaintextHttp: false,
      helperState: hostConfig.helperState,
      helperScope: hostConfig.helperScope,
      canRetryWithCredentials: false,
      canSwitchAccount: false,
      ...(input.remoteName ? { remoteName: input.remoteName } : {}),
      ...(input.previousAttemptFailed ? { previousAttemptFailed: true } : {}),
      ...(input.sshPublicKeyPath ? { sshPublicKeyPath: input.sshPublicKeyPath } : {}),
      ...(input.sshPublicKey ? { sshPublicKey: input.sshPublicKey } : {}),
      ...(sshTestCommand ? { sshTestCommand } : {}),
    };
  }

  if (stage1.kind === "protected_branch" || stage1.kind === "permission_denied") {
    const canSwitchAccount = parsedUrl.transport === "http" || parsedUrl.transport === "https";
    return {
      category: "permission_denied",
      subReason: stage1.subReason,
      transport: parsedUrl.transport,
      host: parsedUrl.host,
      displayRemoteUrl: parsedUrl.displayRemoteUrl,
      providerHint,
      ...(suggestedUsername ? { suggestedUsername } : {}),
      isPlaintextHttp: parsedUrl.transport === "http",
      helperState: hostConfig.helperState,
      helperScope: hostConfig.helperScope,
      canRetryWithCredentials: false,
      canSwitchAccount,
      ...(input.remoteName ? { remoteName: input.remoteName } : {}),
      ...(input.previousAttemptFailed ? { previousAttemptFailed: true } : {}),
    };
  }

  // HTTP / HTTPS credentials or token
  if (parsedUrl.transport !== "http" && parsedUrl.transport !== "https") {
    return null;
  }

  const useTokenCategory: GitRemoteAuthCategory =
    parsedUrl.transport === "https" && (providerHint !== "generic" || stage1.tokenRejected)
      ? "https_token"
      : "http_credentials";

  const subReason: GitRemoteAuthSubReason =
    useTokenCategory === "https_token" ? "token_invalid" : "http_credentials_required";

  return {
    category: useTokenCategory,
    subReason,
    transport: parsedUrl.transport,
    host: parsedUrl.host,
    displayRemoteUrl: parsedUrl.displayRemoteUrl,
    providerHint,
    ...(suggestedUsername ? { suggestedUsername } : {}),
    isPlaintextHttp: parsedUrl.transport === "http",
    helperState: hostConfig.helperState,
    helperScope: hostConfig.helperScope,
    canRetryWithCredentials: true,
    canSwitchAccount: true,
    ...(input.remoteName ? { remoteName: input.remoteName } : {}),
    ...(input.previousAttemptFailed ? { previousAttemptFailed: true } : {}),
  };
}
