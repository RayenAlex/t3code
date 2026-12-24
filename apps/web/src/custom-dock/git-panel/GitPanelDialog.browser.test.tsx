import { createMemoryHistory } from "@tanstack/react-router";
import { GitCommandError } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  GitPanelApplyInput,
  GitPanelApplyResult,
  GitPanelDiff,
  GitPanelDiffInput,
  GitPanelLog,
  GitPanelSnapshot,
} from "@t3tools/contracts/gitCommitPanel";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";

import { Dialog } from "../../components/ui/dialog";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { GitPanelDialog } from "./GitPanelDialog";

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
const INDEX_V2 = "b".repeat(64);

function makeSnapshot(staged: boolean): GitPanelSnapshot {
  return {
    path: "/workspace/render",
    branch: "main",
    head: HEAD_OID,
    upstream: null,
    ahead: 0,
    behind: 0,
    mergeHead: null,
    otherOperation: false,
    indexVersion: staged ? INDEX_V2 : INDEX_V1,
    files: [
      {
        path: "src/app.ts",
        group: staged ? "staged" : "unstaged",
        change: "M",
        added: 2,
        removed: 1,
      },
    ],
    refs: [{ name: "refs/heads/main", oid: HEAD_OID }],
    worktrees: [{ path: "/workspace/render", branch: "main", changed: 1, conflicts: 0 }],
  };
}

it("reconciles file selection with the refreshed snapshot before fetching diff after staging", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-panel-stage-race", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });

  let isStaged = false;
  let postStageInspectStarted = false;
  const postStageInspectGate = Deferred.makeUnsafe<void>();
  const postStageDiffRequests: GitPanelDiffInput["selection"][] = [];

  using _inspect = answerRpc(WS_METHODS.gitPanelInspect, () =>
    Effect.gen(function* () {
      if (isStaged && !postStageInspectStarted) {
        postStageInspectStarted = true;
        yield* Deferred.await(postStageInspectGate);
      }
      return makeSnapshot(isStaged);
    }),
  );

  using _log = answerRpc(WS_METHODS.gitPanelLog, () =>
    Effect.succeed<GitPanelLog>({
      head: HEAD_OID,
      target: HEAD_OID,
      commits: [
        {
          oid: HEAD_OID,
          parents: [],
          author: "Dev",
          date: "2026-01-01T00:00:00Z",
          subject: "Initial commit",
        },
      ],
      more: false,
    }),
  );

  using _diff = answerRpc(WS_METHODS.gitPanelDiff, (input: GitPanelDiffInput) =>
    Effect.suspend(() => {
      if (isStaged) {
        postStageDiffRequests.push(input.selection);
      }
      if (input.selection.kind === "file") {
        const expectedGroup = isStaged ? "staged" : "unstaged";
        if (input.selection.group !== expectedGroup) {
          return Effect.fail(
            new GitCommandError({
              operation: "git.panel.diff",
              command: "git diff",
              cwd: "/workspace/render",
              detail: "The selected file changed. Refresh the file list.",
            }),
          );
        }
        return Effect.succeed<GitPanelDiff>({
          patch: isStaged ? "@@ -1 +1 @@\n+staged-line" : "@@ -1 +1 @@\n+unstaged-line",
          truncated: false,
        });
      }
      return Effect.succeed<GitPanelDiff>({ patch: "", truncated: false });
    }),
  );

  using _apply = answerRpc(WS_METHODS.gitPanelApply, (input: GitPanelApplyInput) =>
    Effect.sync<GitPanelApplyResult>(() => {
      if (input.action.kind === "stage") {
        isStaged = true;
      }
      return { path: input.cwd, outcome: "updated" };
    }),
  );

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
          cwd="/workspace/render"
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  await expect.element(page.getByText("+unstaged-line")).toBeVisible();

  await page.getByRole("button", { name: "Stage: src/app.ts" }).click();

  await vi.waitFor(() => {
    expect(postStageInspectStarted).toBe(true);
  });
  expect(postStageDiffRequests).toEqual([]);
  await expect
    .element(page.getByText("The selected file changed. Refresh the file list."))
    .not.toBeInTheDocument();

  Deferred.doneUnsafe(postStageInspectGate, Exit.void);

  await expect.element(page.getByText("+staged-line")).toBeVisible();
  expect(postStageDiffRequests).toEqual([{ kind: "file", path: "src/app.ts", group: "staged" }]);
  await expect
    .element(page.getByText("The selected file changed. Refresh the file list."))
    .not.toBeInTheDocument();
});

it("disables remote refresh and explains when a remote tracking branch has no configured remote", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-panel-unconfigured-remote", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });

  const orphanCwd = "/workspace/unconfigured-remote";
  const orphanOid = "2".repeat(40);
  const orphanRef = "refs/remotes/upstream/main";
  const appliedActions: GitPanelApplyInput["action"][] = [];

  using _inspect = answerRpc(WS_METHODS.gitPanelInspect, () =>
    Effect.succeed<GitPanelSnapshot>({
      ...makeSnapshot(false),
      path: orphanCwd,
      files: [],
      refs: [
        { name: "refs/heads/main", oid: HEAD_OID },
        { name: "refs/remotes/origin/main", oid: HEAD_OID, canFetch: true },
        { name: orphanRef, oid: orphanOid, canFetch: false },
      ],
      worktrees: [{ path: orphanCwd, branch: "main", changed: 0, conflicts: 0 }],
    }),
  );

  using _log = answerRpc(WS_METHODS.gitPanelLog, (input: { readonly ref?: string }) =>
    Effect.succeed<GitPanelLog>(
      input.ref === orphanRef
        ? { head: HEAD_OID, target: orphanOid, commits: [], more: false }
        : {
            head: HEAD_OID,
            target: HEAD_OID,
            commits: [
              {
                oid: HEAD_OID,
                parents: [],
                author: "Dev",
                date: "2026-01-01T00:00:00Z",
                subject: "Initial commit",
              },
            ],
            more: false,
          },
    ),
  );

  using _diff = answerRpc(WS_METHODS.gitPanelDiff, () =>
    Effect.succeed<GitPanelDiff>({ patch: "", truncated: false }),
  );

  using _apply = answerRpc(WS_METHODS.gitPanelApply, (input: GitPanelApplyInput) =>
    Effect.sync<GitPanelApplyResult>(() => {
      appliedActions.push(input.action);
      return { path: input.cwd, outcome: "updated" };
    }),
  );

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
          cwd={orphanCwd}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  await page.getByRole("button", { name: "upstream/main" }).click();

  await expect
    .element(
      page.getByText("This tracking branch has no configured Git remote and cannot be refreshed."),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Refresh remote branch" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Merge selected branch" })).toBeDisabled();
  await expect.element(page.getByText("No new commits to merge.")).toBeVisible();
  expect(appliedActions).toEqual([]);
});

it("warns and force-deletes unmerged branches and offers force retry after upstream refusal", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-panel-force-delete", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });

  const repoCwd = "/workspace/force-delete";
  const unmergedRef = "refs/heads/feature/unmerged";
  const unmergedOid = "3".repeat(40);
  const upstreamRef = "refs/heads/feature/upstream-ahead";
  const upstreamOid = "4".repeat(40);
  const deletedRefs = new Set<string>();
  const appliedActions: GitPanelApplyInput["action"][] = [];

  using _inspect = answerRpc(WS_METHODS.gitPanelInspect, () =>
    Effect.sync<GitPanelSnapshot>(() => ({
      ...makeSnapshot(false),
      path: repoCwd,
      files: [],
      refs: [
        { name: "refs/heads/main", oid: HEAD_OID },
        ...(!deletedRefs.has(unmergedRef) ? [{ name: unmergedRef, oid: unmergedOid }] : []),
        ...(!deletedRefs.has(upstreamRef) ? [{ name: upstreamRef, oid: upstreamOid }] : []),
      ],
      worktrees: [{ path: repoCwd, branch: "main", changed: 0, conflicts: 0 }],
    })),
  );

  using _log = answerRpc(WS_METHODS.gitPanelLog, (input: { readonly ref?: string }) =>
    Effect.succeed<GitPanelLog>(
      input.ref === unmergedRef
        ? {
            head: HEAD_OID,
            target: unmergedOid,
            commits: [
              {
                oid: unmergedOid,
                parents: [HEAD_OID],
                author: "Dev",
                date: "2026-01-02T00:00:00Z",
                subject: "Second unmerged commit",
              },
              {
                oid: "5".repeat(40),
                parents: [HEAD_OID],
                author: "Dev",
                date: "2026-01-01T12:00:00Z",
                subject: "First unmerged commit",
              },
            ],
            more: false,
          }
        : input.ref === upstreamRef
          ? { head: HEAD_OID, target: upstreamOid, commits: [], more: false }
          : {
              head: HEAD_OID,
              target: HEAD_OID,
              commits: [
                {
                  oid: HEAD_OID,
                  parents: [],
                  author: "Dev",
                  date: "2026-01-01T00:00:00Z",
                  subject: "Initial commit",
                },
              ],
              more: false,
            },
    ),
  );

  using _diff = answerRpc(WS_METHODS.gitPanelDiff, () =>
    Effect.succeed<GitPanelDiff>({ patch: "", truncated: false }),
  );

  using _apply = answerRpc(WS_METHODS.gitPanelApply, (input: GitPanelApplyInput) =>
    Effect.suspend(() => {
      appliedActions.push(input.action);
      if (input.action.kind === "deleteBranch") {
        if (input.action.ref === upstreamRef && input.action.force !== true) {
          return Effect.fail(
            new GitCommandError({
              operation: "GitCommitPanel",
              command: "git",
              cwd: repoCwd,
              detail:
                "The branch is not fully merged into its upstream. Use force delete to remove it anyway.",
            }),
          );
        }
        deletedRefs.add(input.action.ref);
        return Effect.succeed<GitPanelApplyResult>({ path: input.cwd, outcome: "branch_deleted" });
      }
      return Effect.succeed<GitPanelApplyResult>({ path: input.cwd, outcome: "updated" });
    }),
  );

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
          cwd={repoCwd}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  await page.getByRole("button", { name: "feature/unmerged" }).click();
  await expect.element(page.getByText("Second unmerged commit")).toBeVisible();
  await page.getByRole("button", { name: "Delete branch" }).click();
  await expect
    .element(
      page.getByText(
        "This branch has 2 commits not merged into the current branch. Force deleting removes the local branch reference.",
      ),
    )
    .toBeVisible();
  await page.getByRole("button", { name: "Force delete branch" }).click();
  await expect.element(page.getByText("Local branch deleted.")).toBeVisible();

  await page.getByRole("button", { name: "feature/upstream-ahead" }).click();
  await expect.element(page.getByText("No new commits to merge.")).toBeVisible();
  await page.getByRole("button", { name: "Delete branch" }).click();
  await page.getByRole("button", { name: "Confirm deletion" }).click();
  await expect
    .element(
      page.getByText(
        "Safe deletion was refused because this branch is not fully merged. Force deleting removes the local branch reference anyway.",
      ),
    )
    .toBeVisible();
  await page.getByRole("button", { name: "Force delete branch" }).click();
  await expect.element(page.getByText("Local branch deleted.")).toBeVisible();

  expect(appliedActions).toEqual([
    { kind: "deleteBranch", ref: unmergedRef, target: unmergedOid, force: true },
    { kind: "deleteBranch", ref: upstreamRef, target: upstreamOid },
    { kind: "deleteBranch", ref: upstreamRef, target: upstreamOid, force: true },
  ]);
});

it("shows incoming and outgoing track arrows next to diverged local branches", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("git-panel-branch-track-arrows", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });

  const trackCwd = "/workspace/branch-track-arrows";
  const devOid = "5".repeat(40);
  using _inspect = answerRpc(WS_METHODS.gitPanelInspect, () =>
    Effect.succeed<GitPanelSnapshot>({
      ...makeSnapshot(false),
      path: trackCwd,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      files: [],
      refs: [
        { name: "refs/heads/main", oid: HEAD_OID },
        { name: "refs/heads/dev", oid: devOid, ahead: 1, behind: 2 },
      ],
      worktrees: [
        { path: trackCwd, branch: "main", changed: 0, conflicts: 0 },
        { path: `${trackCwd}/dev`, branch: "dev", changed: 0, conflicts: 0 },
      ],
    }),
  );
  using _log = answerRpc(WS_METHODS.gitPanelLog, () =>
    Effect.succeed<GitPanelLog>({
      head: HEAD_OID,
      target: HEAD_OID,
      commits: [],
      more: false,
    }),
  );
  using _diff = answerRpc(WS_METHODS.gitPanelDiff, () =>
    Effect.succeed<GitPanelDiff>({ patch: "", truncated: false }),
  );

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
          cwd={trackCwd}
          worktreePath={undefined}
          onSelectWorktree={vi.fn()}
        />
      </Dialog>
    </>,
    { router: false },
  );

  const devButton = page.getByRole("button", { name: "dev", exact: true });
  await expect.element(devButton).toBeVisible();
  await expect.element(devButton.getByText("2 behind")).toBeInTheDocument();
  await expect.element(devButton.getByText("1 ahead")).toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: "Worktrees" }).getByText("2 behind"))
    .toBeInTheDocument();
});
