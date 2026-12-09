import { assert, describe, it } from "@effect/vitest";

import {
  buildSanitizedRemoteAuthMetadata,
  buildSshTestCommand,
  classifyRemoteAuthStage1,
  containsControlCharacters,
  detectProviderHint,
  isSafeSuggestedUsername,
  normalizeCredentialHost,
  normalizeCredentialPath,
  parseHostCredentialConfigFromNullList,
  parseRemoteUrlForAuth,
} from "./gitRemoteAuthClassification.ts";

describe("gitRemoteAuthClassification", () => {
  it("classifies the 3 SSH sub-reasons accurately without treating them as password auth", () => {
    const hostKeyChanged = classifyRemoteAuthStage1(
      [
        "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
        "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
        "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
        "Host key verification failed.",
        "fatal: Could not read from remote repository.",
      ].join("\n"),
      "push",
    );
    assert.deepEqual(hostKeyChanged, {
      kind: "ssh_host_key_changed",
      reason: "host_key_unverified",
      category: "ssh",
      subReason: "host_key_changed",
    });

    const hostKeyUnknown = classifyRemoteAuthStage1(
      [
        "No ED25519 host key is known for github.com and you have requested strict checking.",
        "Host key verification failed.",
        "fatal: Could not read from remote repository.",
      ].join("\n"),
      "fetch",
    );
    assert.deepEqual(hostKeyUnknown, {
      kind: "ssh_host_key_unknown",
      reason: "host_key_unverified",
      category: "ssh",
      subReason: "host_key_unknown",
    });

    const publickeyDenied = classifyRemoteAuthStage1(
      [
        "git@github.com: Permission denied (publickey).",
        "fatal: Could not read from remote repository.",
      ].join("\n"),
      "push",
    );
    assert.deepEqual(publickeyDenied, {
      kind: "ssh_publickey_denied",
      reason: "authentication_failed",
      category: "ssh",
      subReason: "ssh_publickey_denied",
    });
  });

  it("prioritizes non-fast-forward rejection above auth/permission signals", () => {
    const result = classifyRemoteAuthStage1(
      [
        "remote: You are not allowed to push to protected branch",
        " ! [rejected]        main -> main (non-fast-forward)",
        "error: failed to push some refs to 'https://github.com/org/repo.git'",
      ].join("\n"),
      "push",
    );
    assert.isNull(result);
  });

  it("distinguishes protected branch rejections vs HTTP 403 permission denied vs HTTP 401/credential errors", () => {
    const protectedBranch = classifyRemoteAuthStage1(
      [
        "remote: error: GH006: Protected branch update failed for refs/heads/main.",
        " ! [remote rejected] main -> main (protected branch hook declined)",
        "error: failed to push some refs to 'https://github.com/org/repo.git'",
      ].join("\n"),
      "push",
    );
    assert.deepEqual(protectedBranch, {
      kind: "protected_branch",
      reason: "push_rejected_by_remote",
      category: "permission_denied",
      subReason: "protected_branch",
    });

    const forbidden = classifyRemoteAuthStage1(
      [
        "remote: Permission to org/repo.git denied to alice.",
        "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 403",
      ].join("\n"),
      "push",
    );
    assert.deepEqual(forbidden, {
      kind: "permission_denied",
      reason: "push_rejected_by_remote",
      category: "permission_denied",
      subReason: "permission_denied",
    });

    const forbiddenFetch = classifyRemoteAuthStage1(
      "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 403",
      "fetch",
    );
    assert.deepEqual(forbiddenFetch, {
      kind: "permission_denied",
      reason: "authentication_failed",
      category: "permission_denied",
      subReason: "permission_denied",
    });

    const httpMissingCreds = classifyRemoteAuthStage1(
      "fatal: could not read Username for 'http://192.168.82.190:8888': terminal prompts disabled",
      "push",
    );
    assert.deepEqual(httpMissingCreds, {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: false,
    });

    const gitlabBasicDenied = classifyRemoteAuthStage1(
      [
        "remote: HTTP Basic: Access denied.",
        "fatal: Authentication failed for 'https://gitlab.example.com/team/app.git/'",
      ].join("\n"),
      "fetch",
    );
    assert.deepEqual(gitlabBasicDenied, {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: false,
    });
    const gitlabMeta = buildSanitizedRemoteAuthMetadata({
      stage1: gitlabBasicDenied!,
      parsedUrl: parseRemoteUrlForAuth("https://gitlab.example.com/team/app.git")!,
      hostConfig: {
        helperState: "trusted_available",
        helperScope: "host",
        configuredUsername: null,
      },
    });
    assert.strictEqual(gitlabMeta?.category, "https_token");
    assert.strictEqual(gitlabMeta?.subReason, "token_invalid");

    const genericBasicDenied = classifyRemoteAuthStage1(
      [
        "remote: HTTP Basic: Access denied.",
        "fatal: Authentication failed for 'https://git.corp.local/team/app.git/'",
      ].join("\n"),
      "fetch",
    );
    assert.deepEqual(genericBasicDenied, {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: false,
    });
    const genericBasicMeta = buildSanitizedRemoteAuthMetadata({
      stage1: genericBasicDenied!,
      parsedUrl: parseRemoteUrlForAuth("https://git.corp.local/team/app.git")!,
      hostConfig: {
        helperState: "trusted_available",
        helperScope: "host",
        configuredUsername: null,
      },
    });
    assert.strictEqual(genericBasicMeta?.category, "http_credentials");
    assert.strictEqual(genericBasicMeta?.subReason, "http_credentials_required");

    const genericLooseTokenWord = classifyRemoteAuthStage1(
      [
        "remote: Invalid username or password (or expired session token).",
        "fatal: Authentication failed for 'https://git.corp.local/team/app.git/'",
      ].join("\n"),
      "fetch",
    );
    assert.deepEqual(genericLooseTokenWord, {
      kind: "http_auth",
      reason: "authentication_failed",
      tokenRejected: false,
    });
  });

  it("rejects spoofed remote: output without Git diagnostics, plus proxy/TLS/hook/multi-pushurl failures", () => {
    // Only untrusted remote: lines, no fatal:/error:/[remote rejected] or SSH line
    assert.isNull(
      classifyRemoteAuthStage1(
        "remote: fatal: Authentication failed for 'https://evil.invalid/'",
        "push",
      ),
    );
    assert.isNull(
      classifyRemoteAuthStage1(
        "fatal: unable to access 'https://proxy.corp/': Received HTTP code 407 from proxy after CONNECT",
        "fetch",
      ),
    );
    assert.isNull(
      classifyRemoteAuthStage1(
        "fatal: unable to access 'https://selfsigned.local/': SSL certificate problem: self-signed certificate",
        "fetch",
      ),
    );
    assert.isNull(
      classifyRemoteAuthStage1(
        " ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs",
        "push",
      ),
    );
    assert.isNull(
      classifyRemoteAuthStage1(
        "fatal: Authentication failed for 'https://github.com/a/b.git/'",
        "push",
        { multiPushUrl: true },
      ),
    );
  });

  it("strips URL passwords and filters token-like suggested usernames", () => {
    const parsedWithSecret = parseRemoteUrlForAuth(
      "http://alice:SuperSecret99@192.168.82.190:8888/r/zjsf.git",
    );
    assert.isNotNull(parsedWithSecret);
    assert.strictEqual(parsedWithSecret!.transport, "http");
    assert.strictEqual(parsedWithSecret!.displayRemoteUrl, "http://192.168.82.190:8888/r/zjsf.git");
    assert.strictEqual(parsedWithSecret!.strippedUrl, "http://192.168.82.190:8888/r/zjsf.git");
    assert.isTrue(parsedWithSecret!.hasPasswordInUrl);
    assert.notInclude(parsedWithSecret!.displayRemoteUrl, "SuperSecret99");

    assert.isFalse(isSafeSuggestedUsername("ghp_1234567890abcdefghij"));
    assert.isFalse(isSafeSuggestedUsername("github_pat_secret_value"));
    assert.isFalse(isSafeSuggestedUsername("glpat-abcdefghij12345"));
    assert.isFalse(isSafeSuggestedUsername("x-access-token"));
    assert.isFalse(isSafeSuggestedUsername("oauth2"));
    assert.isFalse(isSafeSuggestedUsername("0123456789abcdef0123456789abcdef01234567"));
    const lowercase52Token = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6";
    assert.isFalse(isSafeSuggestedUsername(lowercase52Token));
    const parsedLowerTokenUrl = parseRemoteUrlForAuth(
      `https://${lowercase52Token}@git.corp.local/team/app.git`,
    );
    assert.isNotNull(parsedLowerTokenUrl);
    assert.strictEqual(
      parsedLowerTokenUrl!.displayRemoteUrl,
      "https://git.corp.local/team/app.git",
    );
    assert.notInclude(parsedLowerTokenUrl!.displayRemoteUrl, lowercase52Token);
    assert.isNull(parsedLowerTokenUrl!.urlUsername);
    assert.isTrue(isSafeSuggestedUsername("suxiaoguang"));

    const metadata = buildSanitizedRemoteAuthMetadata({
      stage1: {
        kind: "http_auth",
        reason: "authentication_failed",
        tokenRejected: false,
      },
      parsedUrl: parsedWithSecret!,
      hostConfig: {
        helperState: "trusted_available",
        helperScope: "path",
        configuredUsername: "suxiaoguang",
      },
    });
    // Because password was embedded in the URL, URL userinfo cannot be suggested;
    // falls back safely or omits dirty passworded userinfo.
    assert.isNotNull(metadata);
    assert.isTrue(metadata!.isPlaintextHttp);
    assert.strictEqual(metadata!.category, "http_credentials");
    assert.strictEqual(metadata!.subReason, "http_credentials_required");
    assert.strictEqual(metadata!.suggestedUsername, "suxiaoguang");
    assert.strictEqual(metadata!.permitId, undefined);

    const httpRetryMeta = buildSanitizedRemoteAuthMetadata({
      stage1: {
        kind: "http_auth",
        reason: "authentication_failed",
        tokenRejected: true,
      },
      parsedUrl: parsedWithSecret!,
      hostConfig: {
        helperState: "not_configured",
        helperScope: "host",
        configuredUsername: null,
      },
      previousAttemptFailed: true,
    });
    assert.strictEqual(httpRetryMeta?.category, "http_credentials");
    assert.strictEqual(httpRetryMeta?.subReason, "http_credentials_required");
    assert.isTrue(httpRetryMeta?.previousAttemptFailed);

    const httpsRetryUrl = parseRemoteUrlForAuth("https://git.corp.local/org/app.git");
    assert.isNotNull(httpsRetryUrl);
    const httpsRetryMeta = buildSanitizedRemoteAuthMetadata({
      stage1: {
        kind: "http_auth",
        reason: "authentication_failed",
        tokenRejected: true,
      },
      parsedUrl: httpsRetryUrl!,
      hostConfig: {
        helperState: "trusted_available",
        helperScope: "host",
        configuredUsername: null,
      },
      previousAttemptFailed: true,
    });
    assert.strictEqual(httpsRetryMeta?.category, "https_token");
    assert.strictEqual(httpsRetryMeta?.subReason, "token_invalid");
  });

  it("blocks SSH test command injection and normalizes credential paths/hosts", () => {
    const normalSsh = parseRemoteUrlForAuth("ssh://git@gitlab.example.com:2222/team/repo.git");
    assert.isNotNull(normalSsh);
    assert.strictEqual(buildSshTestCommand(normalSsh!), "ssh -T -p 2222 git@gitlab.example.com");

    const maliciousHost = buildSshTestCommand({
      transport: "ssh",
      host: "-oProxyCommand=id",
      hostname: "-oProxyCommand=id",
      port: "",
      path: "repo.git",
      normalizedPath: "repo",
      urlUsername: "git",
      hasPasswordInUrl: false,
      strippedUrl: "ssh://invalid/repo.git",
      displayRemoteUrl: "ssh://invalid/repo.git",
    });
    assert.isUndefined(maliciousHost);

    assert.isTrue(containsControlCharacters("user\nprotocol=https"));
    assert.isTrue(containsControlCharacters("secret\rhost=evil"));
    assert.isTrue(containsControlCharacters("pass\0word"));
    assert.isFalse(containsControlCharacters("normal-token_123!"));

    assert.strictEqual(normalizeCredentialPath("/team/repo.git/"), "team/repo");
    assert.strictEqual(normalizeCredentialHost("https", "GitHub.COM:443"), "github.com");
    assert.strictEqual(normalizeCredentialHost("http", "192.168.1.10:80"), "192.168.1.10");
    assert.strictEqual(detectProviderHint("ssh.github.com"), "github");
  });

  it("parses host-only credential helper state and scope accurately", () => {
    const targetUrl = parseRemoteUrlForAuth("https://gitlab.example.com/group/app.git")!;

    const storeConfig = parseHostCredentialConfigFromNullList(
      [
        "credential.helper\nstore --file ~/.git-credentials",
        "credential.https://gitlab.example.com.username\nalice",
        "",
      ].join("\0"),
      targetUrl,
    );
    assert.strictEqual(storeConfig.helperState, "plaintext_store");
    assert.strictEqual(storeConfig.helperScope, "host");
    assert.strictEqual(storeConfig.configuredUsername, "alice");

    const pathScopedManager = parseHostCredentialConfigFromNullList(
      ["credential.usehttppath\ntrue", "credential.helper\nmanager-core", ""].join("\0"),
      targetUrl,
    );
    assert.strictEqual(pathScopedManager.helperState, "trusted_available");
    assert.strictEqual(pathScopedManager.helperScope, "path");

    const resetHelper = parseHostCredentialConfigFromNullList(
      ["credential.helper\nstore", "credential.helper\n", ""].join("\0"),
      targetUrl,
    );
    assert.strictEqual(resetHelper.helperState, "not_configured");

    // Store followed by manager still writes plaintext to store on `git credential approve`.
    const mixedStoreThenManager = parseHostCredentialConfigFromNullList(
      ["credential.helper\nstore", "credential.helper\nmanager-core", ""].join("\0"),
      targetUrl,
    );
    assert.strictEqual(mixedStoreThenManager.helperState, "plaintext_store");

    // Full path, quoted Windows .exe, and exclamation-prefixed store/cache helpers must be classified accurately.
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\n/usr/lib/git-core/git-credential-store", ""].join("\0"),
        targetUrl,
      ).helperState,
      "plaintext_store",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        [
          'credential.helper\n"C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git-credential-store.exe" --file=C:\\creds',
          "",
        ].join("\0"),
        targetUrl,
      ).helperState,
      "plaintext_store",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\n/usr/libexec/git-core/git-credential-cache --timeout=300", ""].join(
          "\0",
        ),
        targetUrl,
      ).helperState,
      "cache_only",
    );

    // Shell-wrapped store helpers, netrc, unknown helpers, and shell metacharacters must never
    // be classified as trusted_available (even when paired with a known keychain helper).
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\n!git credential-store --file ~/.git-credentials", ""].join("\0"),
        targetUrl,
      ).helperState,
      "plaintext_store",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ['credential.helper\n!sh -c "git credential-store --file ~/.creds"', ""].join("\0"),
        targetUrl,
      ).helperState,
      "plaintext_store",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\nosxkeychain; git credential-store", ""].join("\0"),
        targetUrl,
      ).helperState,
      "plaintext_store",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\n!f() { echo ok; }; f", ""].join("\0"),
        targetUrl,
      ).helperState,
      "untrusted_custom",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\ncustom-unknown-helper", ""].join("\0"),
        targetUrl,
      ).helperState,
      "untrusted_custom",
    );
    assert.strictEqual(
      parseHostCredentialConfigFromNullList(
        ["credential.helper\nosxkeychain", "credential.helper\n!my-wrapper", ""].join("\0"),
        targetUrl,
      ).helperState,
      "untrusted_custom",
    );
  });

  it("strips query and fragment from displayRemoteUrl, keeps generic HTTPS on credentials, and blocks unrelated fatal+remote mixing", () => {
    const withQueryAndFrag = parseRemoteUrlForAuth(
      "https://alice:secret-pw@git.corp.local/team/app.git?private_token=SENSITIVE_QUERY_SECRET#frag",
    );
    assert.isNotNull(withQueryAndFrag);
    assert.strictEqual(withQueryAndFrag!.displayRemoteUrl, "https://git.corp.local/team/app.git");
    assert.notInclude(withQueryAndFrag!.displayRemoteUrl, "SENSITIVE_QUERY_SECRET");
    assert.notInclude(withQueryAndFrag!.displayRemoteUrl, "frag");

    // Generic HTTPS plain 401/auth failure stays http_credentials (never misleads with PAT required).
    const genericHttpsUrl = parseRemoteUrlForAuth("https://git.corp.local/team/app.git")!;
    const genericStage1 = classifyRemoteAuthStage1(
      "fatal: Authentication failed for 'https://git.corp.local/team/app.git/'",
      "push",
    );
    assert.isNotNull(genericStage1);
    const genericMeta = buildSanitizedRemoteAuthMetadata({
      stage1: genericStage1!,
      parsedUrl: genericHttpsUrl,
      hostConfig: {
        helperState: "trusted_available",
        helperScope: "host",
        configuredUsername: null,
      },
      previousAttemptFailed: true,
    });
    assert.strictEqual(genericMeta?.category, "http_credentials");
    assert.strictEqual(genericMeta?.subReason, "http_credentials_required");

    // Unrelated Git diagnostic + spoofed `remote:` output must not fabricate 403 or 401 classification.
    assert.isNull(
      classifyRemoteAuthStage1(
        [
          "remote: 403 Forbidden - Permission to repo denied to user",
          "fatal: not a valid object name HEAD",
        ].join("\n"),
        "fetch",
      ),
    );
    assert.isNull(
      classifyRemoteAuthStage1(
        ["remote: 401 Unauthorized", "fatal: bad revision 'missing-ref'"].join("\n"),
        "fetch",
      ),
    );
  });
});
