import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { invalidateVcsRefs } from "@t3tools/client-runtime/state/git";
import { AuthSettingsWriteScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GitCommandError,
  GitRemoteAuthCredentialSaveStatus,
  GitRemoteAuthResumeResult,
} from "@t3tools/contracts/git";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { useContext, useRef, useState } from "react";
import { mSource, msg, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { gitEnvironment } from "../../state/git";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  environmentSession,
  sessionHasScope,
  useEnvironmentScope,
  usePreparedConnection,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  extractGitCommandErrorFromCause,
  extractGitRemoteAuthPermitErrorFromCause,
  isConfidentialRemoteAuthTransport,
} from "./gitRemoteAuthHelpers";

export interface GitRemoteAuthOpenInput {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly operationLabel: string;
  readonly branchLabel: string | null;
  readonly gitError: GitCommandError;
  readonly onSucceeded?: (result: GitRemoteAuthResumeResult) => void;
  readonly onCancelled?: (committedSha?: string) => void;
}

export interface GitRemoteAuthModalSession extends GitRemoteAuthOpenInput {
  readonly threadId: string | null;
  readonly switchingAccount: boolean;
  readonly lastUsername: string | null;
  readonly inlineError: string | null;
  readonly permitInvalidated: boolean;
}

export function formatCredentialSaveNotice(
  status: GitRemoteAuthCredentialSaveStatus,
  resolve: MessageResolver = mSource,
): string | null {
  switch (status) {
    case "submitted":
      return resolve(msg("Credentials were saved to the host credential helper."));
    case "not_configured":
      return resolve(
        msg("Used for this run only because no host credential helper is configured."),
      );
    case "skipped_no_permission":
      return resolve(
        msg("Used for this run only because this connection lacks permission to update settings."),
      );
    case "failed":
      return resolve(msg("Action succeeded, though saving credentials to the host helper failed."));
    case "timed_out":
      return resolve(
        msg("Action succeeded, though saving credentials to the host helper timed out."),
      );
    case "not_requested":
      return null;
  }
}

export function useGitRemoteAuthController(context: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly threadId?: string | null;
}) {
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const [session, setSession] = useState<GitRemoteAuthModalSession | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const cancelledPermitIdsRef = useRef<Set<string>>(new Set());

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(context.environmentId));
  const supportsResume = serverConfig?.environment.capabilities.gitRemoteAuthResume === true;
  const canWriteSourceControl = useEnvironmentScope(
    context.environmentId,
    AuthSourceControlWriteScope,
  );
  const canWriteSettings = useEnvironmentScope(context.environmentId, AuthSettingsWriteScope);
  const preparedConnection = usePreparedConnection(context.environmentId);
  const isTransportConfidential = isConfidentialRemoteAuthTransport(
    preparedConnection._tag === "Some" ? preparedConnection.value : null,
  );

  const resumeCommand = useAtomCommand(gitEnvironment.remoteAuthResume, { reportFailure: false });
  const cancelCommand = useAtomCommand(gitEnvironment.remoteAuthCancel, { reportFailure: false });

  const normalizedThreadId = context.threadId ?? null;

  // Derive active session synchronously so switching project/repo/thread/env drops secret UI immediately.
  const activeSession =
    session !== null &&
    context.environmentId === session.environmentId &&
    context.cwd === session.cwd &&
    normalizedThreadId === session.threadId
      ? session
      : null;

  const openFromError = (input: GitRemoteAuthOpenInput): boolean => {
    if (!input.gitError.remoteAuth) {
      return false;
    }
    setIsSubmitting(false);
    submittingRef.current = false;
    setSession({
      ...input,
      threadId: normalizedThreadId,
      switchingAccount: false,
      lastUsername: null,
      inlineError: null,
      permitInvalidated: false,
    });
    return true;
  };

  const handleResumeFailure = (
    current: GitRemoteAuthModalSession,
    cause: Parameters<typeof formatEnvironmentQueryError>[0],
    submittedUsername: string | null,
  ) => {
    const nextGitError = extractGitCommandErrorFromCause(cause);
    if (nextGitError?.remoteAuth) {
      setSession({
        ...current,
        gitError: nextGitError,
        switchingAccount: false,
        lastUsername: submittedUsername,
        inlineError: null,
        permitInvalidated: false,
      });
      return;
    }

    const permitError = extractGitRemoteAuthPermitErrorFromCause(cause);
    if (permitError) {
      if (permitError.reason === "cancelled") {
        setSession(null);
        current.onCancelled?.(permitError.committedSha);
        return;
      }
      setSession({
        ...current,
        inlineError: permitError.detail,
        permitInvalidated: true,
      });
      return;
    }

    setSession({
      ...current,
      inlineError: formatEnvironmentQueryError(cause, m),
    });
  };

  const submitResume = async (
    payload:
      | {
          readonly mode: "credentials";
          readonly username: string;
          readonly secret: string;
          readonly remember: boolean;
        }
      | {
          readonly mode: "retry_without_credentials";
        },
  ) => {
    if (!activeSession || activeSession.permitInvalidated || submittingRef.current) {
      return;
    }
    const permitId = activeSession.gitError.remoteAuth?.permitId;
    if (!permitId || !supportsResume || !canWriteSourceControl) {
      return;
    }

    const snapshotSession = activeSession;
    if (payload.mode === "credentials") {
      const preparedForSend = Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(snapshotSession.environmentId)),
      );
      if (!isConfidentialRemoteAuthTransport(preparedForSend)) {
        setSession({
          ...snapshotSession,
          inlineError: m(
            msg(
              "Refusing to send credentials over an unencrypted remote connection. Use HTTPS, WSS, T3 Connect, or local loopback.",
            ),
          ),
        });
        return;
      }
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    const allowRemember =
      payload.mode === "credentials" &&
      payload.remember &&
      sessionHasScope(
        registry.get(environmentSession.sessionStateAtom(snapshotSession.environmentId)),
        AuthSettingsWriteScope,
      );

    const outcome = await resumeCommand({
      environmentId: snapshotSession.environmentId,
      input:
        payload.mode === "credentials"
          ? {
              permitId,
              mode: "credentials",
              ...(payload.username.trim().length > 0 ? { username: payload.username.trim() } : {}),
              secret: Redacted.make(payload.secret),
              remember: allowRemember,
            }
          : {
              permitId,
              mode: "retry_without_credentials",
            },
    }).then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "thrown" as const, error }),
    );

    if (cancelledPermitIdsRef.current.has(permitId)) {
      if (outcome.kind === "result" && outcome.result._tag === "Success") {
        invalidateVcsRefs(registry, { environmentId: snapshotSession.environmentId });
      }
      return;
    }

    submittingRef.current = false;
    setIsSubmitting(false);

    if (outcome.kind === "thrown") {
      setSession({
        ...snapshotSession,
        inlineError:
          outcome.error instanceof Error
            ? outcome.error.message
            : m(msg("The environment request failed.")),
      });
      return;
    }

    if (outcome.result._tag === "Success") {
      invalidateVcsRefs(registry, { environmentId: snapshotSession.environmentId });
      setSession(null);
      snapshotSession.onSucceeded?.(outcome.result.value);
      return;
    }

    const submittedUsername =
      payload.mode === "credentials"
        ? payload.username.trim().length > 0
          ? payload.username.trim()
          : null
        : snapshotSession.lastUsername;

    handleResumeFailure(snapshotSession, outcome.result.cause, submittedUsername);
  };

  const cancelAndClose = () => {
    const current = activeSession;
    submittingRef.current = false;
    setIsSubmitting(false);
    setSession(null);
    if (!current || current.permitInvalidated) {
      return;
    }
    const permitId = current.gitError.remoteAuth?.permitId;
    if (!permitId || !supportsResume || !canWriteSourceControl) {
      return;
    }
    cancelledPermitIdsRef.current.add(permitId);
    void cancelCommand({
      environmentId: current.environmentId,
      input: { permitId },
    }).then((result) => {
      if (result._tag === "Success" && result.value.cancelled) {
        current.onCancelled?.(result.value.committedSha);
      }
    });
  };

  const switchAccount = () => {
    setSession((current) =>
      current
        ? {
            ...current,
            switchingAccount: true,
            lastUsername: null,
            inlineError: null,
          }
        : null,
    );
  };

  return {
    activeSession,
    isSubmitting,
    isTransportConfidential,
    supportsResume,
    canWriteSourceControl,
    canWriteSettings,
    openFromError,
    submitResume,
    cancelAndClose,
    switchAccount,
  };
}
