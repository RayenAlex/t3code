import type { GitRemoteAuthMetadata } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  BanIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useId, useState, type SubmitEvent } from "react";
import { useGT } from "gt-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  providerDisplayLabel,
  resolveRemoteAuthViewMode,
  type GitRemoteAuthViewMode,
} from "./gitRemoteAuthHelpers";
import type { GitRemoteAuthModalSession } from "./useGitRemoteAuthController";

export interface GitRemoteAuthDialogProps {
  readonly session: GitRemoteAuthModalSession | null;
  readonly isSubmitting: boolean;
  readonly isTransportConfidential?: boolean;
  readonly supportsResume: boolean;
  readonly canWriteSourceControl: boolean;
  readonly canWriteSettings: boolean;
  readonly onSubmitCredentials: (input: {
    readonly username: string;
    readonly secret: string;
    readonly remember: boolean;
  }) => Promise<void>;
  readonly onRetryWithoutCredentials: () => Promise<void>;
  readonly onSwitchAccount: () => void;
  readonly onCancel: () => void;
}

function getHeaderCopy(
  gt: ReturnType<typeof useGT>,
  mode: GitRemoteAuthViewMode,
  remoteAuth: GitRemoteAuthMetadata,
) {
  const provider = providerDisplayLabel(remoteAuth.providerHint);
  switch (mode) {
    case "http_credentials":
      return {
        tone: "warning" as const,
        title: remoteAuth.previousAttemptFailed
          ? gt`Re-enter Git credentials`
          : gt`Git credentials required`,
        description: remoteAuth.isPlaintextHttp
          ? gt`This HTTP remote requires a username and password to continue.`
          : gt`Enter your username and password or access token to continue.`,
      };
    case "https_token":
      return {
        tone: "warning" as const,
        title: gt`Re-enter Git access token`,
        description: provider
          ? gt`${{ provider }} rejected the current credentials. Enter a valid Personal Access Token or password to continue.`
          : gt`The remote rejected the current credentials. Enter a valid Personal Access Token or password to continue.`,
      };
    case "ssh_host_changed":
      return {
        tone: "error" as const,
        title: gt`SSH host key changed`,
        description: gt`The remote server fingerprint no longer matches your local known_hosts record.`,
      };
    case "ssh_host_unknown":
      return {
        tone: "warning" as const,
        title: gt`SSH host key not verified`,
        description: gt`Verify the server's SSH host fingerprint in a terminal before continuing.`,
      };
    case "ssh_publickey_denied":
      return {
        tone: "warning" as const,
        title: gt`SSH key authentication failed`,
        description: gt`This repository uses SSH and cannot authenticate with a password. Check your local SSH key.`,
      };
    case "protected_branch":
      return {
        tone: "error" as const,
        title: gt`Target branch is protected`,
        description: gt`The remote rejected direct writes to this protected branch.`,
      };
    case "permission_denied":
      return {
        tone: "error" as const,
        title: gt`Permission denied (403)`,
        description: gt`Your credentials were accepted or checked, but this account lacks write permission.`,
      };
  }
}

function getTransportBadgeLabel(
  gt: ReturnType<typeof useGT>,
  mode: GitRemoteAuthViewMode,
  remoteAuth: GitRemoteAuthMetadata,
): string {
  const provider = providerDisplayLabel(remoteAuth.providerHint);
  switch (mode) {
    case "http_credentials":
      return remoteAuth.isPlaintextHttp ? gt`HTTP · Plaintext` : gt`HTTPS · Credentials`;
    case "https_token":
      return provider ? gt`${{ provider }} · Token auth` : gt`HTTPS · Token auth`;
    case "ssh_host_changed":
      return gt`SSH · Host key mismatch`;
    case "ssh_host_unknown":
      return gt`SSH · Fingerprint check`;
    case "ssh_publickey_denied":
      return gt`SSH · Public key auth`;
    case "protected_branch":
      return gt`Protected branch`;
    case "permission_denied":
      return gt`Permission denied (403)`;
  }
}

function RememberHelpText(props: {
  readonly remoteAuth: GitRemoteAuthMetadata;
  readonly canWriteSettings: boolean;
}) {
  const gt = useGT();
  const host = props.remoteAuth.host;
  if (!props.canWriteSettings) {
    return (
      <span>
        {gt`Settings write permission is required to save credentials on this host; single-use only.`}
      </span>
    );
  }
  switch (props.remoteAuth.helperState) {
    case "not_configured":
      return (
        <span>
          {gt`No host credential helper is configured. Credentials apply to this operation only.`}
        </span>
      );
    case "plaintext_store":
      return (
        <span>
          {props.remoteAuth.helperScope === "host"
            ? gt`Host helper stores plaintext on disk and applies to the entire host ${{ host }}.`
            : gt`Host helper stores plaintext credentials on disk.`}
        </span>
      );
    case "untrusted_custom":
      return (
        <span>
          {props.remoteAuth.helperScope === "host"
            ? gt`Host uses a custom or unverified credential helper (may store plaintext) and applies to the entire host ${{ host }}.`
            : gt`Host uses a custom or unverified credential helper (may store plaintext).`}
        </span>
      );
    case "cache_only":
      return (
        <span>{gt`Host helper caches credentials in memory temporarily for future runs.`}</span>
      );
    case "trusted_available":
      return (
        <span>
          {props.remoteAuth.helperScope === "host"
            ? gt`Applies to the entire host ${{ host }} (not restricted to this repository path).`
            : gt`Updates the host credential helper only after this operation succeeds.`}
        </span>
      );
  }
}

interface GitRemoteAuthFormContentProps {
  readonly session: GitRemoteAuthModalSession;
  readonly remoteAuth: GitRemoteAuthMetadata;
  readonly isSubmitting: boolean;
  readonly isTransportConfidential: boolean;
  readonly canAttemptResume: boolean;
  readonly canWriteSettings: boolean;
  readonly onSubmitCredentials: GitRemoteAuthDialogProps["onSubmitCredentials"];
  readonly onRetryWithoutCredentials: GitRemoteAuthDialogProps["onRetryWithoutCredentials"];
  readonly onSwitchAccount: () => void;
  readonly onCancel: () => void;
}

function GitRemoteAuthFormContent(props: GitRemoteAuthFormContentProps) {
  const gt = useGT();
  const formId = useId();
  const remoteAuth = props.remoteAuth;
  const mode = resolveRemoteAuthViewMode(remoteAuth, props.session.switchingAccount);
  const isCredentialMode = mode === "http_credentials" || mode === "https_token";
  const canRememberHost = props.canWriteSettings && remoteAuth.helperState !== "not_configured";

  const [username, setUsername] = useState(
    props.session.switchingAccount
      ? ""
      : (props.session.lastUsername ?? remoteAuth.suggestedUsername ?? ""),
  );
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const defaultRemember = canRememberHost && remoteAuth.helperState === "trusted_available";
  const [rememberChoice, setRememberChoice] = useState<boolean | null>(null);
  const remember = canRememberHost ? (rememberChoice ?? defaultRemember) : false;
  const [copiedKey, setCopiedKey] = useState<"pubkey" | "sshcmd" | null>(null);

  const headerCopy = getHeaderCopy(gt, mode, remoteAuth);
  const transportBadge = getTransportBadgeLabel(gt, mode, remoteAuth);
  const targetBadgeLabel = props.session.branchLabel
    ? `${props.session.operationLabel} · ${props.session.branchLabel}`
    : props.session.operationLabel;

  const copyText = (text: string, tag: "pubkey" | "sshcmd") => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(tag);
    });
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!props.canAttemptResume || props.isSubmitting) {
      return;
    }
    if (isCredentialMode) {
      if (!props.isTransportConfidential || secret.length === 0) return;
      const submittedUsername = username;
      const submittedSecret = secret;
      const submittedRemember = remember;
      setSecret("");
      void props.onSubmitCredentials({
        username: submittedUsername,
        secret: submittedSecret,
        remember: submittedRemember,
      });
      return;
    }
    void props.onRetryWithoutCredentials();
  };

  const provider = providerDisplayLabel(remoteAuth.providerHint);
  const canShowSwitchAccount =
    !isCredentialMode &&
    remoteAuth.canSwitchAccount &&
    props.canAttemptResume &&
    (remoteAuth.transport === "http" || remoteAuth.transport === "https");

  return (
    <>
      <DialogHeader>
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/60 text-foreground">
            {headerCopy.tone === "error" ? (
              mode === "ssh_host_changed" ? (
                <ShieldAlertIcon className="size-4 text-destructive" aria-hidden />
              ) : (
                <BanIcon className="size-4 text-destructive" aria-hidden />
              )
            ) : mode === "ssh_publickey_denied" || mode === "ssh_host_unknown" ? (
              <AlertTriangleIcon className="size-4 text-warning" aria-hidden />
            ) : (
              <KeyRoundIcon className="size-4 text-primary" aria-hidden />
            )}
          </div>
          <div className="min-w-0">
            <DialogTitle>{headerCopy.title}</DialogTitle>
            <DialogDescription className="mt-1">{headerCopy.description}</DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <DialogPanel>
        <form className="space-y-3.5" id={formId} onSubmit={handleSubmit}>
          <div className="space-y-2 rounded-xl border border-border/80 bg-muted/35 p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge size="sm" variant="info">
                {targetBadgeLabel}
              </Badge>
              <Badge
                size="sm"
                variant={
                  remoteAuth.isPlaintextHttp && isCredentialMode
                    ? "warning"
                    : headerCopy.tone === "error"
                      ? "error"
                      : "outline"
                }
              >
                {transportBadge}
              </Badge>
            </div>
            <div className="break-all font-mono text-xs text-muted-foreground">
              {remoteAuth.displayRemoteUrl}
            </div>
          </div>

          {props.session.inlineError && (
            <Alert variant="error" size="compact">
              <AlertTriangleIcon aria-hidden />
              <AlertDescription>{props.session.inlineError}</AlertDescription>
            </Alert>
          )}

          {remoteAuth.previousAttemptFailed && isCredentialMode && !props.session.inlineError && (
            <Alert variant="error" size="compact">
              <AlertTriangleIcon aria-hidden />
              <AlertDescription>
                {gt`The username or secret was rejected (previous input was not saved). Please check and try again.`}
              </AlertDescription>
            </Alert>
          )}

          {isCredentialMode && !props.isTransportConfidential && (
            <Alert variant="error" size="compact">
              <ShieldAlertIcon aria-hidden />
              <AlertTitle>{gt`Encrypted connection required`}</AlertTitle>
              <AlertDescription>
                {gt`Credentials cannot be submitted over an unencrypted remote connection. Switch to HTTPS/WSS, T3 Connect, or a local loopback connection.`}
              </AlertDescription>
            </Alert>
          )}

          {isCredentialMode && remoteAuth.isPlaintextHttp && (
            <Alert variant="warning" size="compact">
              <AlertTriangleIcon aria-hidden />
              <AlertTitle>{gt`Unencrypted HTTP connection`}</AlertTitle>
              <AlertDescription>
                {gt`Credentials will be transmitted in plaintext over HTTP. Only continue on a trusted local network.`}
              </AlertDescription>
            </Alert>
          )}

          {isCredentialMode && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <label className="font-medium text-foreground" htmlFor="git-remote-auth-username">
                    {gt`Username`}
                  </label>
                  <span className="text-muted-foreground">
                    {mode === "https_token" && provider
                      ? gt`${{ provider }} account or token username`
                      : gt`Optional if the server uses a fixed account`}
                  </span>
                </div>
                <Input
                  autoComplete="username"
                  disabled={props.isSubmitting}
                  font="mono"
                  id="git-remote-auth-username"
                  name="git-remote-auth-username"
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder={
                    mode === "https_token" ? gt`e.g. git-username or oauth2` : gt`e.g. developer`
                  }
                  value={username}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <label className="font-medium text-foreground" htmlFor="git-remote-auth-secret">
                    {mode === "https_token"
                      ? gt`Personal Access Token (PAT) or password`
                      : gt`Password or access token`}
                  </label>
                  {mode === "https_token" && (
                    <span className="text-muted-foreground">
                      {gt`Requires repository write scope`}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    autoComplete="current-password"
                    autoFocus
                    disabled={props.isSubmitting}
                    font="mono"
                    id="git-remote-auth-secret"
                    name="git-remote-auth-secret"
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder={
                      mode === "https_token"
                        ? gt`Paste Personal Access Token or password`
                        : gt`Enter password`
                    }
                    type={showSecret ? "text" : "password"}
                    value={secret}
                  />
                  <Button
                    aria-label={showSecret ? gt`Hide password` : gt`Show password`}
                    disabled={props.isSubmitting}
                    onClick={() => setShowSecret((prev) => !prev)}
                    size="icon-sm"
                    type="button"
                    variant="outline"
                  >
                    {showSecret ? (
                      <EyeOffIcon className="size-3.5" aria-hidden />
                    ) : (
                      <EyeIcon className="size-3.5" aria-hidden />
                    )}
                  </Button>
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/80 bg-muted/25 p-3">
                <Checkbox
                  checked={remember}
                  disabled={!canRememberHost || props.isSubmitting}
                  onCheckedChange={(checked) => setRememberChoice(checked === true)}
                />
                <div className="min-w-0 space-y-0.5 text-xs">
                  <div className="font-medium text-foreground">
                    {remoteAuth.previousAttemptFailed
                      ? gt`Update saved credentials after verification succeeds`
                      : gt`Save to host credential helper`}
                  </div>
                  <div className="text-muted-foreground">
                    <RememberHelpText
                      canWriteSettings={props.canWriteSettings}
                      remoteAuth={remoteAuth}
                    />
                  </div>
                </div>
              </label>
            </div>
          )}

          {mode === "ssh_publickey_denied" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 p-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-medium text-foreground">
                    {gt`1. Confirm your public key is added to the Git host`}
                  </div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">
                    {remoteAuth.sshPublicKeyPath
                      ? gt`Detected key: ${{ path: remoteAuth.sshPublicKeyPath }}`
                      : gt`No default SSH public key (~/.ssh/*.pub) was detected.`}
                  </div>
                </div>
                {remoteAuth.sshPublicKey && (
                  <Button
                    onClick={() => copyText(remoteAuth.sshPublicKey ?? "", "pubkey")}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {copiedKey === "pubkey" ? (
                      <CheckIcon className="size-3" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3" aria-hidden />
                    )}
                    <span>{copiedKey === "pubkey" ? gt`Copied` : gt`Copy key`}</span>
                  </Button>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 p-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-medium text-foreground">
                    {gt`2. Check whether ssh-agent has your private key loaded`}
                  </div>
                  <div className="text-2xs text-muted-foreground">
                    {gt`If your key uses a passphrase, unlock it in a terminal (ssh-add) and then retry.`}
                  </div>
                </div>
                {remoteAuth.sshTestCommand && (
                  <Button
                    onClick={() => copyText(remoteAuth.sshTestCommand ?? "", "sshcmd")}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {copiedKey === "sshcmd" ? (
                      <CheckIcon className="size-3" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3" aria-hidden />
                    )}
                    <span>{copiedKey === "sshcmd" ? gt`Copied` : gt`Copy test`}</span>
                  </Button>
                )}
              </div>

              {remoteAuth.sshTestCommand && (
                <div className="rounded-lg border border-border/70 bg-muted/50 px-3 py-2 font-mono text-xs text-foreground">
                  {remoteAuth.sshTestCommand}
                </div>
              )}
            </div>
          )}

          {(mode === "ssh_host_unknown" || mode === "ssh_host_changed") && (
            <div className="space-y-2.5">
              <Alert size="compact" variant={mode === "ssh_host_changed" ? "error" : "warning"}>
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {mode === "ssh_host_changed"
                    ? gt`Do not blindly trust a changed host key`
                    : gt`Verify fingerprint before trusting host`}
                </AlertTitle>
                <AlertDescription>
                  {mode === "ssh_host_changed"
                    ? gt`Verify the server fingerprint with your administrator. If the server key intentionally rotated, update ~/.ssh/known_hosts in a terminal before retrying.`
                    : gt`Connect once in a terminal to inspect and confirm the SSH host fingerprint into ~/.ssh/known_hosts, then retry here.`}
                </AlertDescription>
              </Alert>

              {remoteAuth.sshTestCommand && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-2">
                  <code className="truncate font-mono text-xs text-foreground">
                    {remoteAuth.sshTestCommand}
                  </code>
                  <Button
                    onClick={() => copyText(remoteAuth.sshTestCommand ?? "", "sshcmd")}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {copiedKey === "sshcmd" ? (
                      <CheckIcon className="size-3" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3" aria-hidden />
                    )}
                    <span>{copiedKey === "sshcmd" ? gt`Copied` : gt`Copy`}</span>
                  </Button>
                </div>
              )}
            </div>
          )}

          {(mode === "permission_denied" || mode === "protected_branch") && (
            <Alert size="compact" variant="info">
              <LockIcon aria-hidden />
              <AlertDescription>
                {mode === "protected_branch"
                  ? gt`Direct pushes to this branch are blocked by server policy. Push to a feature branch and open a pull request instead.`
                  : gt`This is usually not an invalid password: check that your account has write access or that your token includes repository write permissions.`}
              </AlertDescription>
            </Alert>
          )}
        </form>
      </DialogPanel>

      <DialogFooter>
        <div className="flex w-full flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 text-xs text-muted-foreground">
            {canShowSwitchAccount ? (
              <Button
                disabled={props.isSubmitting}
                onClick={props.onSwitchAccount}
                size="xs"
                type="button"
                variant="ghost"
              >
                {gt`Switch account & retry`}
              </Button>
            ) : (
              <span>
                {isCredentialMode
                  ? gt`Sent directly to the server runtime; never written to logs.`
                  : gt`Retry once the configuration check above is complete.`}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2">
            <Button onClick={props.onCancel} type="button" variant="outline">
              {gt`Cancel`}
            </Button>
            {props.canAttemptResume && (
              <Button
                disabled={
                  props.isSubmitting ||
                  (isCredentialMode && (!props.isTransportConfidential || secret.length === 0))
                }
                form={formId}
                type="submit"
                variant="default"
              >
                {props.isSubmitting
                  ? gt`Retrying…`
                  : isCredentialMode
                    ? gt`Authenticate & Continue`
                    : gt`Retry`}
              </Button>
            )}
          </div>
        </div>
      </DialogFooter>
    </>
  );
}

export function GitRemoteAuthDialog(props: GitRemoteAuthDialogProps) {
  const session = props.session;
  const remoteAuth = session?.gitError.remoteAuth ?? null;
  const canAttemptResume =
    session !== null &&
    remoteAuth !== null &&
    !session.permitInvalidated &&
    props.supportsResume &&
    props.canWriteSourceControl &&
    Boolean(remoteAuth.permitId);

  const formKey =
    session && remoteAuth
      ? `${session.environmentId}\0${session.cwd}\0${session.threadId ?? ""}\0${remoteAuth.permitId ?? "static"}\0${session.switchingAccount ? "switch" : "normal"}`
      : "closed";
  const isTransportConfidential = props.isTransportConfidential ?? true;

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          props.onCancel();
        }
      }}
      open={session !== null && remoteAuth !== null}
    >
      <DialogPopup className="max-w-lg" showCloseButton>
        {session && remoteAuth && (
          <GitRemoteAuthFormContent
            canAttemptResume={canAttemptResume}
            canWriteSettings={props.canWriteSettings}
            isSubmitting={props.isSubmitting}
            isTransportConfidential={isTransportConfidential}
            key={formKey}
            onCancel={props.onCancel}
            onRetryWithoutCredentials={props.onRetryWithoutCredentials}
            onSubmitCredentials={props.onSubmitCredentials}
            onSwitchAccount={props.onSwitchAccount}
            remoteAuth={remoteAuth}
            session={session}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}
