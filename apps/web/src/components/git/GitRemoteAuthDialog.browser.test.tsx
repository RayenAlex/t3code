import { createMemoryHistory } from "@tanstack/react-router";
import {
  GitCommandError,
  WS_METHODS,
  type GitPanelApplyInput,
  type GitPanelDiff,
  type GitPanelLog,
  type GitPanelSnapshot,
  type GitRemoteAuthCancelInput,
  type GitRemoteAuthResumeInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";

import { Dialog } from "../ui/dialog";
import { isConfidentialRemoteAuthTransport } from "./gitRemoteAuthHelpers";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { GitPanelDialog } from "../../custom-dock/git-panel/GitPanelDialog";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const HEAD_OID = "1".repeat(40);
const INDEX_V1 = "a".repeat(64);
const WORKSPACE_CWD = "/workspace/render";

function makeAheadSnapshot(): GitPanelSnapshot {
  return {
    path: WORKSPACE_CWD,
    branch: "main",
    head: HEAD_OID,
    upstream: "origin/main",
    ahead: 2,
    behind: 0,
    mergeHead: null,
    otherOperation: false,
    indexVersion: INDEX_V1,
    files: [],
    refs: [{ name: "refs/heads/main", oid: HEAD_OID, ahead: 2, behind: 0 }],
    worktrees: [{ path: WORKSPACE_CWD, branch: "main", changed: 0, conflicts: 0 }],
  };
}

function makeInspectAndLogStubs() {
  const inspect = answerRpc(WS_METHODS.gitPanelInspect, () =>
    Effect.succeed<GitPanelSnapshot>(makeAheadSnapshot()),
  );
  const log = answerRpc(WS_METHODS.gitPanelLog, () =>
    Effect.succeed<GitPanelLog>({
      head: HEAD_OID,
      target: HEAD_OID,
      commits: [],
      more: false,
    }),
  );
  const diff = answerRpc(WS_METHODS.gitPanelDiff, () =>
    Effect.succeed<GitPanelDiff>({ patch: "", truncated: false }),
  );
  return {
    [Symbol.dispose]() {
      diff[Symbol.dispose]();
      log[Symbol.dispose]();
      inspect[Symbol.dispose]();
    },
  };
}

it("opens HTTP credentials modal on panel push failure, resets secret after failed retry, and shows host save feedback on success", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-remote-auth-http", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _panelStubs = makeInspectAndLogStubs();

  const receivedResumes: Array<{
    permitId: string;
    mode: string;
    username?: string;
    secret?: string;
    remember?: boolean;
  }> = [];

  using _apply = answerRpc(WS_METHODS.gitPanelApply, (_input: GitPanelApplyInput) =>
    Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.pushCurrentBranch",
        command: "git push",
        cwd: WORKSPACE_CWD,
        reason: "authentication_failed",
        detail: "Git could not authenticate with the remote.",
        remoteAuth: {
          category: "http_credentials",
          subReason: "http_credentials_required",
          transport: "http",
          host: "192.168.82.190:8888",
          displayRemoteUrl: "http://192.168.82.190:8888/r/zjsf.git",
          providerHint: "generic",
          suggestedUsername: "alice",
          isPlaintextHttp: true,
          helperState: "trusted_available",
          helperScope: "path",
          canRetryWithCredentials: true,
          canSwitchAccount: true,
          permitId: "permit-http-1",
          operationKind: "panel_push",
          branchName: "main",
        },
      }),
    ),
  );

  using _resume = answerRpc(WS_METHODS.gitRemoteAuthResume, (input: GitRemoteAuthResumeInput) => {
    receivedResumes.push({
      permitId: input.permitId,
      mode: input.mode,
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.secret !== undefined ? { secret: Redacted.value(input.secret) } : {}),
      ...(input.remember !== undefined ? { remember: input.remember } : {}),
    });
    if (input.permitId === "permit-http-1") {
      return Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.pushCurrentBranch",
          command: "git push",
          cwd: WORKSPACE_CWD,
          reason: "authentication_failed",
          detail: "Invalid credentials.",
          remoteAuth: {
            category: "http_credentials",
            subReason: "http_credentials_required",
            transport: "http",
            host: "192.168.82.190:8888",
            displayRemoteUrl: "http://192.168.82.190:8888/r/zjsf.git",
            providerHint: "generic",
            suggestedUsername: "alice",
            isPlaintextHttp: true,
            helperState: "trusted_available",
            helperScope: "path",
            canRetryWithCredentials: true,
            canSwitchAccount: true,
            permitId: "permit-http-2",
            operationKind: "panel_push",
            branchName: "main",
            previousAttemptFailed: true,
          },
        }),
      );
    }
    return Effect.succeed({
      outcome: {
        _tag: "panel" as const,
        result: { path: WORKSPACE_CWD, outcome: "pushed" as const },
      },
      credentialSaveStatus: "submitted" as const,
    });
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(
    <>
      <AppRoot router={router} />
      <Dialog open>
        <GitPanelDialog
          environmentId={ENVIRONMENT_ID}
          cwd={WORKSPACE_CWD}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  const pushButton = page.getByRole("button", { name: "Push current branch" });
  await expect.element(pushButton).toBeVisible();
  await pushButton.click();

  await expect
    .element(page.getByRole("heading", { name: "Git credentials required" }))
    .toBeVisible();
  await expect.element(page.getByText("Unencrypted HTTP connection")).toBeVisible();

  const usernameInput = page.getByLabelText("Username");
  const secretInput = page.getByLabelText("Password or access token");
  await expect.element(usernameInput).toHaveValue("alice");
  await secretInput.fill("wrong-secret-1");

  // Password reveal toggle
  await page.getByRole("button", { name: "Show password" }).click();
  await expect.element(secretInput).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  await expect.element(secretInput).toHaveAttribute("type", "password");

  await page.getByRole("button", { name: "Authenticate & Continue" }).click();

  // Attempt 1 failed -> reissued permit-http-2, error banner shown, and previous secret cleared
  await expect
    .element(
      page.getByText(
        "The username or secret was rejected (previous input was not saved). Please check and try again.",
      ),
    )
    .toBeVisible();
  await expect.element(secretInput).toHaveValue("");

  await secretInput.fill("valid-secret-2");
  await page.getByRole("button", { name: "Authenticate & Continue" }).click();

  await expect
    .element(
      page.getByText(
        "Current branch pushed. (Credentials were saved to the host credential helper.)",
      ),
    )
    .toBeVisible();
  expect(receivedResumes).toEqual([
    {
      permitId: "permit-http-1",
      mode: "credentials",
      username: "alice",
      secret: "wrong-secret-1",
      remember: true,
    },
    {
      permitId: "permit-http-2",
      mode: "credentials",
      username: "alice",
      secret: "valid-secret-2",
      remember: true,
    },
  ]);
});

it("handles 403 account switching by clearing prefilled username and calls cancel RPC cleanly", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-remote-auth-403", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _panelStubs = makeInspectAndLogStubs();

  const cancelledPermits: string[] = [];
  using _apply = answerRpc(WS_METHODS.gitPanelApply, () =>
    Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.pushCurrentBranch",
        command: "git push",
        cwd: WORKSPACE_CWD,
        reason: "push_rejected_by_remote",
        detail:
          "The remote rejected the request because your account lacks write or repository permissions.",
        remoteAuth: {
          category: "permission_denied",
          subReason: "permission_denied",
          transport: "https",
          host: "gitlab.example.com",
          displayRemoteUrl: "https://readonly_user@gitlab.example.com/team/repo.git",
          providerHint: "gitlab",
          suggestedUsername: "readonly_user",
          isPlaintextHttp: false,
          helperState: "trusted_available",
          helperScope: "host",
          canRetryWithCredentials: false,
          canSwitchAccount: true,
          permitId: "permit-403",
          operationKind: "panel_push",
        },
      }),
    ),
  );
  using _cancel = answerRpc(WS_METHODS.gitRemoteAuthCancel, (input: GitRemoteAuthCancelInput) => {
    cancelledPermits.push(input.permitId);
    return Effect.succeed({ cancelled: true });
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(
    <>
      <AppRoot router={router} />
      <Dialog open>
        <GitPanelDialog
          environmentId={ENVIRONMENT_ID}
          cwd={WORKSPACE_CWD}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  await page.getByRole("button", { name: "Push current branch" }).click();
  await expect
    .element(page.getByRole("heading", { name: "Permission denied (403)" }))
    .toBeVisible();
  expect(document.querySelector("input[type='password']")).toBeNull();

  await page.getByRole("button", { name: "Switch account & retry" }).click();
  await expect
    .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
    .toBeVisible();
  // Switching account clears previously suggested username so the user does not accidentally resend the read-only user
  await expect.element(page.getByLabelText("Username")).toHaveValue("");

  await page.getByRole("button", { name: "Cancel" }).click();
  await expect
    .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
    .not.toBeInTheDocument();
  expect(cancelledPermits).toEqual(["permit-403"]);
});

it("renders SSH publickey diagnostics without password inputs and sends retry_without_credentials", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-remote-auth-ssh", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _panelStubs = makeInspectAndLogStubs();

  const resumedModes: string[] = [];
  using _apply = answerRpc(WS_METHODS.gitPanelApply, () =>
    Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.pushCurrentBranch",
        command: "git push",
        cwd: WORKSPACE_CWD,
        reason: "authentication_failed",
        detail: "Git could not authenticate with the remote.",
        remoteAuth: {
          category: "ssh",
          subReason: "ssh_publickey_denied",
          transport: "ssh",
          host: "github.com",
          displayRemoteUrl: "git@github.com:org/repo.git",
          providerHint: "github",
          isPlaintextHttp: false,
          helperState: "not_configured",
          helperScope: "host",
          canRetryWithCredentials: false,
          canSwitchAccount: false,
          permitId: "permit-ssh-1",
          sshPublicKeyPath: "~/.ssh/id_ed25519.pub",
          sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey user@host",
          sshTestCommand: "ssh -T git@github.com",
        },
      }),
    ),
  );
  using _resume = answerRpc(WS_METHODS.gitRemoteAuthResume, (input: GitRemoteAuthResumeInput) => {
    resumedModes.push(`${input.permitId}:${input.mode}`);
    return Effect.succeed({
      outcome: {
        _tag: "panel" as const,
        result: { path: WORKSPACE_CWD, outcome: "pushed" as const },
      },
      credentialSaveStatus: "not_requested" as const,
    });
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(
    <>
      <AppRoot router={router} />
      <Dialog open>
        <GitPanelDialog
          environmentId={ENVIRONMENT_ID}
          cwd={WORKSPACE_CWD}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  await page.getByRole("button", { name: "Push current branch" }).click();
  await expect
    .element(page.getByRole("heading", { name: "SSH key authentication failed" }))
    .toBeVisible();
  await expect.element(page.getByText("Detected key: ~/.ssh/id_ed25519.pub")).toBeVisible();
  await expect.element(page.getByText("ssh -T git@github.com")).toBeVisible();
  expect(document.querySelector("input[type='password']")).toBeNull();

  await page.getByRole("button", { name: "Retry" }).click();
  await expect.element(page.getByText("Current branch pushed.")).toBeVisible();
  expect(resumedModes).toEqual(["permit-ssh-1:retry_without_credentials"]);
});

it("immediately hides the modal and discards typed secret when active cwd switches", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-remote-auth-cwd-switch", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _panelStubs = makeInspectAndLogStubs();

  using _apply = answerRpc(WS_METHODS.gitPanelApply, () =>
    Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.pushCurrentBranch",
        command: "git push",
        cwd: WORKSPACE_CWD,
        reason: "authentication_failed",
        detail: "Authentication failed.",
        remoteAuth: {
          category: "https_token",
          subReason: "token_invalid",
          transport: "https",
          host: "github.com",
          displayRemoteUrl: "https://github.com/org/repo.git",
          providerHint: "github",
          suggestedUsername: "alice",
          isPlaintextHttp: false,
          helperState: "trusted_available",
          helperScope: "host",
          canRetryWithCredentials: true,
          canSwitchAccount: true,
          permitId: "permit-switch-1",
        },
      }),
    ),
  );

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const screen = await render(
    <>
      <AppRoot router={router} />
      <Dialog open>
        <GitPanelDialog
          environmentId={ENVIRONMENT_ID}
          cwd={WORKSPACE_CWD}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  try {
    await page.getByRole("button", { name: "Push current branch" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
      .toBeVisible();
    await page
      .getByLabelText("Personal Access Token (PAT) or password")
      .fill("ephemeral-pat-secret");

    await screen.rerender(
      <>
        <AppRoot router={router} />
        <Dialog open>
          <GitPanelDialog
            environmentId={ENVIRONMENT_ID}
            cwd="/workspace/another-repo"
            worktreePath={undefined}
            onSelectWorktree={vi.fn()}
          />
        </Dialog>
      </>,
    );

    await expect
      .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("ephemeral-pat-secret");
  } finally {
    await screen[Symbol.asyncDispose]();
  }
});

it("allows immediate cancel while resume is running and clears secret when switching threadId on the same checkout", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-remote-auth-cancel-inflight", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _panelStubs = makeInspectAndLogStubs();

  const events: string[] = [];
  const releaseResumeRef: { current: (() => void) | null } = { current: null };
  using _apply = answerRpc(WS_METHODS.gitPanelApply, () =>
    Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.pushCurrentBranch",
        command: "git push",
        cwd: WORKSPACE_CWD,
        reason: "authentication_failed",
        detail: "Authentication failed.",
        remoteAuth: {
          category: "https_token",
          subReason: "token_invalid",
          transport: "https",
          host: "github.com",
          displayRemoteUrl: "https://github.com/org/repo.git",
          providerHint: "github",
          suggestedUsername: "alice",
          isPlaintextHttp: false,
          helperState: "trusted_available",
          helperScope: "host",
          canRetryWithCredentials: true,
          canSwitchAccount: true,
          permitId: "permit-cancel-inflight",
        },
      }),
    ),
  );
  using _resume = answerRpc(WS_METHODS.gitRemoteAuthResume, () =>
    Effect.callback<never, GitCommandError>((resume) => {
      events.push("resume:start");
      releaseResumeRef.current = () =>
        resume(
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.pushCurrentBranch",
              command: "git push",
              cwd: WORKSPACE_CWD,
              reason: "authentication_failed",
              detail: "Late failure after cancel",
            }),
          ),
        );
    }),
  );
  using _cancel = answerRpc(WS_METHODS.gitRemoteAuthCancel, (input: GitRemoteAuthCancelInput) => {
    events.push(`cancel:${input.permitId}`);
    return Effect.succeed({ cancelled: true });
  });

  // Verify client confidentiality check blocks plain remote ws:// connections while allowing loopback/wss/relay.
  expect(
    isConfidentialRemoteAuthTransport({
      socketUrl: "ws://remote.example.com:3773/ws",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never),
  ).toBe(false);
  expect(
    isConfidentialRemoteAuthTransport({
      socketUrl: "wss://remote.example.com:3773/ws",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never),
  ).toBe(true);

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const screen = await render(
    <>
      <AppRoot router={router} />
      <Dialog open>
        <GitPanelDialog
          environmentId={ENVIRONMENT_ID}
          cwd={WORKSPACE_CWD}
          threadId="thread-1"
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  try {
    // 1. Trigger auth dialog, submit, and immediately cancel while resume RPC is in flight.
    await page.getByRole("button", { name: "Push current branch" }).click();
    await page.getByLabelText("Personal Access Token (PAT) or password").fill("token-inflight");
    await page.getByRole("button", { name: "Authenticate & Continue" }).click();

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
      .not.toBeInTheDocument();
    expect(events).toEqual(["resume:start", "cancel:permit-cancel-inflight"]);
    releaseResumeRef.current?.();
    await expect.element(page.getByText("Late failure after cancel")).not.toBeInTheDocument();

    // 2. Re-open and switch threadId on same cwd -> modal closes and clears typed secret.
    await page.getByRole("button", { name: "Push current branch" }).click();
    await page.getByLabelText("Personal Access Token (PAT) or password").fill("thread-secret-pat");
    await screen.rerender(
      <>
        <AppRoot router={router} />
        <Dialog open>
          <GitPanelDialog
            environmentId={ENVIRONMENT_ID}
            cwd={WORKSPACE_CWD}
            threadId="thread-2"
            worktreePath={undefined}
            onSelectWorktree={vi.fn()}
          />
        </Dialog>
      </>,
    );
    await expect
      .element(page.getByRole("heading", { name: "Re-enter Git access token" }))
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("thread-secret-pat");
  } finally {
    await screen[Symbol.asyncDispose]();
  }
});
