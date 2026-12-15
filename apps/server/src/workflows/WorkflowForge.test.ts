import { assert, it } from "@effect/vitest";
import {
  IssueTrackerKind,
  type Project,
  ProjectId,
  type PullRequestActionInput,
  type PullRequestDetail,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ForgeApi from "./forgeApi.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const unexpected = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

const project: Project = {
  id: projectId,
  title: "App",
  workspaceRoot: "/home/me/app",
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  deletedAt: null,
};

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

const issueServiceLayer = Layer.succeed(
  IssueService.IssueService,
  IssueService.IssueService.of({
    list: unexpected("IssueService.list"),
    summaries: unexpected("IssueService.summaries"),
    detail: unexpected("IssueService.detail"),
    linkMetadata: unexpected("IssueService.linkMetadata"),
    comments: unexpected("IssueService.comments"),
    templates: unexpected("IssueService.templates"),
    candidates: unexpected("IssueService.candidates"),
    create: unexpected("IssueService.create"),
    comment: () => Effect.void,
    update: unexpected("IssueService.update"),
    setState: unexpected("IssueService.setState"),
    react: unexpected("IssueService.react"),
    projectScope: unexpected("IssueService.projectScope"),
    resolveUrl: unexpected("IssueService.resolveUrl"),
  }),
);

const projectServiceLayer = Layer.succeed(
  ProjectService.ProjectService,
  ProjectService.ProjectService.of({
    create: unexpected("ProjectService.create"),
    bootstrap: unexpected("ProjectService.bootstrap"),
    update: unexpected("ProjectService.update"),
    finishClone: unexpected("ProjectService.finishClone"),
    delete: unexpected("ProjectService.delete"),
    getById: unexpected("ProjectService.getById"),
    getByWorkspaceRoot: () => Effect.succeedSome(project),
    workspaceScanDirectory: unexpected("ProjectService.workspaceScanDirectory"),
    snapshot: Effect.die(new Error("Unexpected call to ProjectService.snapshot")),
    listPage: unexpected("ProjectService.listPage"),
    getShell: unexpected("ProjectService.getShell"),
    listShells: unexpected("ProjectService.listShells"),
    topologyRevision: Effect.die(new Error("Unexpected call to ProjectService.topologyRevision")),
  }),
);

const makeForgeLayer = (options?: {
  readonly detail?: PullRequestDetail;
  readonly onRunAction?: (input: PullRequestActionInput) => void;
}) =>
  WorkflowForge.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        issueServiceLayer,
        pullRequestServiceTestLayer({
          runAction: (input) =>
            Effect.sync(() => {
              options?.onRunAction?.(input);
              return undefined;
            }),
          detail: () => Effect.succeed(options?.detail ?? pullRequestDetail),
        }),
        projectServiceLayer,
      ),
    ),
  );

const forge = makeForgeLayer();

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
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
          { project: "/home/me/app", url: "https://github.com/Me/App/pull/7" },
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
        { kind: "issue", key: '["github","github.com","me/app","3"]', title: "", state: undefined },
      ],
    );
    assert.deepStrictEqual(noted[1]!.address, {
      projectId,
      host: "github.com",
      repository: "me/app",
      number: 7,
    });
  }).pipe(Effect.provide(forge)),
);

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
