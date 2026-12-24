import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { PullRequestActionInput, PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";
import * as Exit from "effect/Exit";
import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ForgeApi from "./forgeApi.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: "1".repeat(40),
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge", "enable-auto-merge", "close"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve"],
    requestReviewers: true,
  },
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  listIssues?: IssueService.IssueService["Service"]["list"],
  pullRequests?: ReturnType<typeof pullRequestServiceTestLayer>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [makeProject(workspaceRoot)],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.succeed(changeRequestDetail),
            runAction: () => Effect.void,
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        prHarness.projectService,
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      const issuesLayer =
        listIssues === undefined
          ? issueServiceLayer
          : Layer.effect(
              IssueService.IssueService,
              Effect.map(IssueService.IssueService, (real) =>
                IssueService.IssueService.of({ ...real, list: listIssues }),
              ),
            ).pipe(Layer.provide(issueServiceLayer));
      return WorkflowForge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(issuesLayer, pullRequests ?? prHarness.layer, projectServiceLayer),
        ),
      );
    }),
  );

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    yield* Effect.gen(function* () {
      const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
      const noted: Array<ReferenceInput> = [];
      const inStep = Context.make(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      });
      const issue = {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      };
      yield* Effect.provideContext(
        Effect.all([
          // By its address, then as a listing names it: the same pull request either way.
          pullRequests.act(
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
            "merge",
          ),
          pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
          issues.comment(issue, "Looking at it."),
        ]),
        inStep,
      );
      // Outside a step nothing is kept.
      yield* issues.comment(issue, "Again.");
      assert.deepStrictEqual(
        noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
        [
          { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
          {
            kind: "pullRequest",
            key: '["github.com","me/app",7]',
            title: "Minutes wrap at the hour",
            state: "merged",
          },
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const issueListResult = {
  entries: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
      displayKey: "#3",
      title: "Issue 3",
      url: "https://github.com/me/app/issues/3",
      author: null,
      state: { category: "open" as const, name: "open" },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    },
  ],
  errors: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      message: "Linear unavailable",
    },
  ],
  trackers: [],
  viewers: {},
  nextCursors: {},
};

it.effect("an issue listing missing a tracker scope says it is incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let current = issueListResult;
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const partial = yield* issues.listPage({ project: workspaceRoot });
      assert.isTrue(partial.incomplete);
      assert.lengthOf(partial.entries, 1);
      assert.lengthOf(yield* issues.list({ project: workspaceRoot }), 1);

      current = { ...issueListResult, errors: [] };
      assert.isFalse((yield* issues.listPage({ project: workspaceRoot })).incomplete);
    }).pipe(Effect.provide(makeForge(workspaceRoot, () => Effect.succeed(current))));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const pullRequestDetail: PullRequestDetail = {
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: ["merge", "enable-auto-merge", "close"],
    mergeMethods: ["merge", "squash", "rebase", "fast-forward"],
    search: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: ["comment", "approve"] },
    reviewers: { request: true, listCandidates: true },
  },
  viewerPermissions: {
    actions: ["merge", "enable-auto-merge", "close"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve"],
    requestReviewers: true,
  },
  projectId,
  projectTitle: "App",
  workspaceRoot: "/home/me/app",
  repository: "Me/App",
  number: 7,
  title: "Minutes wrap at the hour",
  body: "",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "fix/minutes",
  baseBranch: "main",
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true, "fast-forward": true },
};

const makePullRequestDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  ...pullRequestDetail,
  state: "open",
  headBranch: "feat/atomic",
  headSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  mergedAt: null,
  ...overrides,
});

const makeForgeLayer = (options: {
  readonly detail: PullRequestDetail;
  readonly onRunAction: (input: PullRequestActionInput) => void;
}) =>
  makeForge(
    options.detail.workspaceRoot,
    undefined,
    pullRequestServiceTestLayer({
      runAction: (input) =>
        Effect.sync(() => {
          options.onRunAction(input);
          return undefined;
        }),
      detail: () => Effect.succeed(options.detail),
    }),
  ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);

it.effect(
  "passes verified expectedHeadSha through to PullRequestService.runAction on atomic forges",
  () =>
    Effect.gen(function* () {
      const calls: Array<PullRequestActionInput> = [];
      const headSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const layer = makeForgeLayer({
        detail: makePullRequestDetail({
          provider: SourceControlProviderKind.make("github"),
          headSha,
        }),
        onRunAction: (input) => void calls.push(input),
      });

      yield* Effect.gen(function* () {
        const { pullRequests } = yield* WorkflowForge.WorkflowForge;
        yield* pullRequests.act(
          { projectId, host: "github.com", repository: "Me/App", number: 7 },
          "merge",
          { mergeMethod: "squash", expectedHeadSha: headSha.toUpperCase() },
        );
      }).pipe(Effect.provide(layer));

      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0]!.action, "merge");
      assert.strictEqual(calls[0]!.mergeMethod, "squash");
      assert.strictEqual(calls[0]!.expectedHeadSha, headSha);
    }),
);

it.effect("blocks merge when expectedHeadSha drifts or uses a short prefix", () =>
  Effect.gen(function* () {
    const calls: Array<PullRequestActionInput> = [];
    const headSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const layer = makeForgeLayer({
      detail: makePullRequestDetail({
        provider: SourceControlProviderKind.make("github"),
        headSha,
      }),
      onRunAction: (input) => void calls.push(input),
    });

    const pr = { projectId, host: "github.com", repository: "Me/App", number: 7 };

    const drifted = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(pr, "merge", {
        mergeMethod: "squash",
        expectedHeadSha: "ffffffffffffffffffffffffffffffffffffffff",
      });
    }).pipe(Effect.provide(layer), Effect.exit);

    assert.isTrue(Exit.isFailure(drifted));
    if (Exit.isFailure(drifted)) {
      const error = drifted.cause.reasons[0];
      assert.isDefined(error);
      assert.strictEqual(error._tag === "Fail" ? error.error.code : undefined, "head_sha_drift");
    }

    const prefixAttempt = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(pr, "merge", {
        expectedHeadSha: headSha.slice(0, 10),
      });
    }).pipe(Effect.provide(layer), Effect.exit);

    assert.isTrue(Exit.isFailure(prefixAttempt));
    if (Exit.isFailure(prefixAttempt)) {
      const error = prefixAttempt.cause.reasons[0];
      assert.strictEqual(error?._tag === "Fail" ? error.error.code : undefined, "head_sha_drift");
    }

    assert.strictEqual(calls.length, 0);
  }),
);

it.effect(
  "refuses atomic expectedHeadSha merge and demands manual confirmation on unsupported forges or methods",
  () =>
    Effect.gen(function* () {
      const headSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const pr = { projectId, host: "origin.cursor.com", repository: "Me/App", number: 7 };
      const unsupportedCases = [
        { provider: "cursor-origin", action: "merge" as const, mergeMethod: "merge" as const },
        { provider: "cursor-origin", action: "merge" as const, mergeMethod: "squash" as const },
        { provider: "bitbucket", action: "merge" as const, mergeMethod: "merge" as const },
        { provider: "azure-devops", action: "merge" as const, mergeMethod: "squash" as const },
        { provider: "gitlab", action: "merge" as const, mergeMethod: "rebase" as const },
        {
          provider: "tanstack-source",
          action: "enable-auto-merge" as const,
          mergeMethod: "merge" as const,
        },
        {
          provider: "custom-unknown-host",
          action: "merge" as const,
          mergeMethod: "merge" as const,
        },
      ];

      for (const testCase of unsupportedCases) {
        const calls: Array<PullRequestActionInput> = [];
        const layer = makeForgeLayer({
          detail: makePullRequestDetail({
            provider: SourceControlProviderKind.make(testCase.provider),
            headSha,
          }),
          onRunAction: (input) => void calls.push(input),
        });

        const exit = yield* ForgeApi.pullRequests
          .act(pr, testCase.action, {
            mergeMethod: testCase.mergeMethod,
            expectedHeadSha: headSha,
          })
          .pipe(Effect.provide(layer), Effect.exit);

        assert.isTrue(
          Exit.isFailure(exit),
          `Expected refusal for ${testCase.provider}/${testCase.action}/${testCase.mergeMethod}`,
        );
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons[0];
          assert.strictEqual(
            failure?._tag === "Fail" ? failure.error.code : undefined,
            "atomic_head_sha_unsupported",
          );
          assert.strictEqual(
            failure?._tag === "Fail" ? failure.error.requireManualConfirmation : undefined,
            true,
          );
        }
        assert.strictEqual(calls.length, 0);

        const cap = yield* ForgeApi.pullRequests
          .checkAtomicMerge(pr, {
            action: testCase.action,
            mergeMethod: testCase.mergeMethod,
          })
          .pipe(Effect.provide(layer));
        assert.strictEqual(cap.supported, false);
        assert.strictEqual(cap.requireManualConfirmation, true);
      }

      assert.strictEqual(
        WorkflowForge.supportsAtomicExpectedHeadSha({
          provider: "gitlab",
          action: "merge",
          mergeMethod: "squash",
        }),
        true,
      );
      assert.strictEqual(
        WorkflowForge.supportsAtomicExpectedHeadSha({
          provider: "forgejo",
          action: "merge",
          mergeMethod: "fast-forward",
        }),
        true,
      );
      assert.strictEqual(
        WorkflowForge.supportsAtomicExpectedHeadSha({
          provider: "gitcafe",
          action: "merge",
          mergeMethod: "merge",
        }),
        true,
      );
      assert.strictEqual(
        WorkflowForge.supportsAtomicExpectedHeadSha({
          provider: "tanstack-source",
          action: "merge",
          mergeMethod: "squash",
        }),
        true,
      );
    }),
);
