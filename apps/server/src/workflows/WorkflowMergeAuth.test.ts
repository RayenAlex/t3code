import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActionInput,
  PullRequestCheck,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type * as SessionStore from "../auth/SessionStore.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import type { AuthSessionRepositoryError } from "../persistence/Errors.ts";
import AuthAccessManagementMigration from "../persistence/Migrations/020_AuthAccessManagement.ts";
import AuthSessionClientMetadataMigration from "../persistence/Migrations/021_AuthSessionClientMetadata.ts";
import AuthSessionLastConnectedAtMigration from "../persistence/Migrations/022_AuthSessionLastConnectedAt.ts";
import AuthAuthorizationScopesMigration from "../persistence/Migrations/031_AuthAuthorizationScopes.ts";
import AuthSessionClientConnectionMigration from "../persistence/Migrations/041_AuthSessionClientConnection.ts";
import AuthConnectDevicesMigration from "../persistence/Migrations/090_AuthConnectDevices.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as StepServices from "./stepServices.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import * as WorkflowInitiatorStore from "./WorkflowInitiatorStore.ts";
import * as WorkflowMergeAuth from "./WorkflowMergeAuth.ts";

const PROJECT_ID = ProjectId.make("project-alpha");
const OTHER_PROJECT_ID = ProjectId.make("project-beta");
const SESSION_ID = AuthSessionId.make("sess_p4_test_1");
const REVIEWED_SHA = "1111111111111111111111111111111111111111";
const DRIFTED_SHA = "2222222222222222222222222222222222222222";
const TEST_INITIATOR_SECRET = new TextEncoder().encode("test-initiator-secret-32-bytes!!");
const TEST_POLICY_SECRET = new TextEncoder().encode("test-policy-secret-32-bytes!!!!!");

const makeCheck = (
  name: string,
  status: PullRequestCheck["status"],
  extra?: Partial<PullRequestCheck>,
): PullRequestCheck => ({
  name: TrimmedNonEmptyString.make(name),
  status,
  description: null,
  url: null,
  ...extra,
});

const makeDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
  ({
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: ["merge", "enable-auto-merge", "close"],
      mergeMethods: ["merge", "squash", "rebase", "fast-forward"],
      search: true,
      review: { inlineComment: true, reply: true, resolve: true, verdicts: ["approve"] },
      reviewers: { request: true, listCandidates: true },
    },
    viewerPermissions: {
      actions: ["merge", "enable-auto-merge", "close"],
      comment: true,
      resolve: true,
      verdicts: ["approve"],
      requestReviewers: true,
    },
    projectId: PROJECT_ID,
    projectTitle: "Alpha",
    workspaceRoot: "/workspace/alpha",
    repository: "acme/alpha",
    number: 42,
    title: "Add PRD discussion P4 merge guard",
    body: "",
    url: "https://github.com/acme/alpha/pull/42",
    author: null,
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 40,
    deletions: 5,
    changedFiles: 3,
    headBranch: "feat/p4-merge",
    headSha: REVIEWED_SHA,
    baseBranch: "main",
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [
      makeCheck("ci/typecheck", "success", { required: true }),
      makeCheck("ci/unit-tests", "success", { required: true }),
    ],
    mergeCapabilities: {
      merge: true,
      squash: true,
      rebase: true,
      "fast-forward": false,
    },
    workflowApprovalsRequired: 0,
    ...overrides,
  }) as PullRequestDetail;

const pullRequestAddress = {
  projectId: PROJECT_ID,
  host: "github.com",
  repository: "acme/alpha",
  number: 42,
};

const makeVerifiedSession = (
  expiresAt: DateTime.Utc,
  overrides: Partial<SessionStore.VerifiedSession> = {},
): SessionStore.VerifiedSession => ({
  sessionId: SESSION_ID,
  token: "opaque-token-not-persisted",
  method: "bearer-access-token",
  client: {
    label: "MacBook Pro",
    deviceType: "desktop",
  },
  expiresAt,
  subject: "user:alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSourceControlWriteScope],
  ...overrides,
});

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
  assert.isTrue(Exit.isFailure(exit), "Expected Effect to fail");
  if (Exit.isFailure(exit)) {
    const reason = exit.cause.reasons[0];
    assert.isDefined(reason);
    assert.strictEqual(reason._tag, "Fail");
    if (reason._tag === "Fail") {
      return reason.error;
    }
  }
  throw new Error("unreachable");
};

const withHarness = <A, E>(
  options: {
    readonly initialDetail?: PullRequestDetail;
  },
  use: (harness: {
    readonly runActionCalls: Array<PullRequestActionInput>;
    readonly setDetail: (detail: PullRequestDetail) => void;
    readonly createLiveSession: (input?: {
      readonly sessionId?: AuthSessionId;
      readonly subject?: string;
      readonly scopes?: ReadonlyArray<
        | typeof AuthOrchestrationReadScope
        | typeof AuthOrchestrationOperateScope
        | typeof AuthSourceControlWriteScope
      >;
      readonly expiresOffset?: Duration.Input;
    }) => Effect.Effect<
      SessionStore.VerifiedSession,
      AuthSessionRepositoryError,
      AuthSessions.AuthSessionRepository
    >;
    readonly enableDefaultPolicy: (
      overrides?: Partial<WorkflowMergeAuth.SetProjectAutoMergePolicyInput>,
    ) => Effect.Effect<
      WorkflowMergeAuth.ProjectAutoMergePolicy,
      WorkflowMergeAuth.WorkflowMergeAuthorizationError,
      WorkflowMergeAuth.WorkflowMergeAuth
    >;
  }) => Effect.Effect<
    A,
    E,
    | WorkflowMergeAuth.WorkflowMergeAuth
    | WorkflowInitiatorStore.WorkflowInitiatorStore
    | StepServices.KeyValues
    | AuthSessions.AuthSessionRepository
    | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-workflow-merge-auth-",
    });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    const migrated = Layer.effectDiscard(
      AuthAccessManagementMigration.pipe(
        Effect.andThen(AuthSessionClientMetadataMigration),
        Effect.andThen(AuthSessionLastConnectedAtMigration),
        Effect.andThen(AuthAuthorizationScopesMigration),
        Effect.andThen(AuthSessionClientConnectionMigration),
        Effect.andThen(AuthConnectDevicesMigration),
        Effect.andThen(WorkflowsMigration),
      ),
    );

    let currentDetail = options.initialDetail ?? makeDetail();
    const runActionCalls: Array<PullRequestActionInput> = [];

    const forgeLayer = WorkflowForge.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(IssueService.IssueService)({}),
          Layer.mock(PullRequestService.PullRequestService)({
            pollsChecks: () => false,
            detail: () => Effect.sync(() => currentDetail),
            runAction: (input) =>
              Effect.sync(() => {
                runActionCalls.push(input);
                return undefined;
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getByWorkspaceRoot: () => Effect.succeedSome({ id: PROJECT_ID } as never),
          }),
        ),
      ),
    );

    const dbAndStores = Layer.mergeAll(
      StepServices.layerKeyValues,
      AuthSessions.layer,
      migrated,
    ).pipe(Layer.provideMerge(database));

    const initiatorStoreLayer = WorkflowInitiatorStore.layerWithSecret(TEST_INITIATOR_SECRET).pipe(
      Layer.provideMerge(dbAndStores),
      Layer.provide(NodeCrypto.layer),
    );

    const sessionVerifierLayer = WorkflowMergeAuth.layerSessionVerifier.pipe(
      Layer.provide(dbAndStores),
    );

    const mergeAuthLayer = WorkflowMergeAuth.layerWithSecret(TEST_POLICY_SECRET).pipe(
      Layer.provideMerge(initiatorStoreLayer),
      Layer.provideMerge(forgeLayer),
      Layer.provideMerge(sessionVerifierLayer),
      Layer.provide(NodeCrypto.layer),
    );

    const createLiveSession = (input?: {
      readonly sessionId?: AuthSessionId;
      readonly subject?: string;
      readonly scopes?: ReadonlyArray<
        | typeof AuthOrchestrationReadScope
        | typeof AuthOrchestrationOperateScope
        | typeof AuthSourceControlWriteScope
      >;
      readonly expiresOffset?: Duration.Input;
    }) =>
      Effect.gen(function* () {
        const authSessions = yield* AuthSessions.AuthSessionRepository;
        const now = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(now, input?.expiresOffset ?? Duration.hours(1));
        const sessionId = input?.sessionId ?? SESSION_ID;
        const subject = input?.subject ?? "user:alice";
        const scopes = input?.scopes ?? [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthSourceControlWriteScope,
        ];
        yield* authSessions.create({
          sessionId,
          subject,
          scopes: [...scopes],
          method: "bearer-access-token",
          client: {
            label: "MacBook Pro",
            ipAddress: null,
            userAgent: null,
            deviceType: "desktop",
            os: "macOS",
            browser: null,
          },
          issuedAt: now,
          expiresAt,
        });
        return makeVerifiedSession(expiresAt, { sessionId, subject, scopes: [...scopes] });
      });

    const enableDefaultPolicy = (
      overrides?: Partial<WorkflowMergeAuth.SetProjectAutoMergePolicyInput>,
    ) =>
      Effect.gen(function* () {
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;
        return yield* mergeAuth.setProjectPolicy({
          projectId: PROJECT_ID,
          allowFullAuto: true,
          allowedWorkflows: ["prd-discussion"],
          allowedBaseBranches: ["main"],
          allowedMergeMethods: ["merge", "squash"],
          trustedHealthChecks: {
            requiredCheckNames: ["ci/typecheck", "ci/unit-tests"],
          },
          ...overrides,
        });
      });

    return yield* Effect.provide(
      use({
        runActionCalls,
        setDetail: (detail) => {
          currentDetail = detail;
        },
        createLiveSession,
        enableDefaultPolicy,
      }),
      mergeAuthLayer,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect(
  "executes atomic expectedHeadSha merge when persisted initiator, live session, project policy, and trusted checks all verify",
  () =>
    withHarness({}, ({ runActionCalls, createLiveSession, enableDefaultPolicy }) =>
      Effect.gen(function* () {
        const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;

        const session = yield* createLiveSession();
        yield* enableDefaultPolicy();
        const recorded = yield* initiators.recordFromVerifiedSession({
          runId: "run-ok-1",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session,
        });
        assert.strictEqual(recorded.initiator.sessionId, SESSION_ID);

        const verified = yield* mergeAuth.executeAuthorizedMerge({
          runId: "run-ok-1",
          workflow: "prd-discussion",
          pullRequest: pullRequestAddress,
          expectedHeadSha: REVIEWED_SHA,
          mergeMethod: "squash",
        });

        assert.strictEqual(verified.verifiedHeadSha, REVIEWED_SHA);
        assert.strictEqual(verified.initiatorSubject, "user:alice");
        assert.strictEqual(verified.initiatorSessionId, SESSION_ID);
        assert.deepStrictEqual(verified.passingRequiredChecks, ["ci/typecheck", "ci/unit-tests"]);

        assert.strictEqual(runActionCalls.length, 1);
        assert.strictEqual(runActionCalls[0]!.action, "merge");
        assert.strictEqual(runActionCalls[0]!.mergeMethod, "squash");
        assert.strictEqual(runActionCalls[0]!.expectedHeadSha, REVIEWED_SHA);
      }),
    ),
);

it.effect(
  "blocks merge when initiator session is revoked, expired, missing, scope-downgraded, or explicitly run-revoked",
  () =>
    withHarness({}, ({ runActionCalls, createLiveSession, enableDefaultPolicy }) =>
      Effect.gen(function* () {
        const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;
        const authSessions = yield* AuthSessions.AuthSessionRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* enableDefaultPolicy();

        // 1. Live session revoked after run started
        const revokedSessionId = AuthSessionId.make("sess_revoked");
        const revokedSession = yield* createLiveSession({ sessionId: revokedSessionId });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-revoked-session",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session: revokedSession,
        });
        const now = yield* DateTime.now;
        yield* authSessions.revoke({ sessionId: revokedSessionId, revokedAt: now });

        const revokedErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-revoked-session",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(revokedErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(revokedErr)) {
          assert.strictEqual(revokedErr.code, "session_revoked");
        }

        // 2. Live session scopes downgraded in DB (source-control:write removed)
        const downgradedSessionId = AuthSessionId.make("sess_downgraded");
        const downgradedSession = yield* createLiveSession({ sessionId: downgradedSessionId });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-downgraded-scope",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session: downgradedSession,
        });
        yield* sql`
          UPDATE auth_sessions
          SET scopes = ${JSON.stringify([AuthOrchestrationReadScope, AuthOrchestrationOperateScope])}
          WHERE session_id = ${downgradedSessionId}
        `;

        const scopeErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-downgraded-scope",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(scopeErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(scopeErr)) {
          assert.strictEqual(scopeErr.code, "scope_revoked");
        }

        // 3. Live session expired in DB
        const expiredSessionId = AuthSessionId.make("sess_expired");
        const expiredSession = yield* createLiveSession({ sessionId: expiredSessionId });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-expired-session",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session: expiredSession,
        });
        const past = DateTime.formatIso(DateTime.subtractDuration(now, Duration.minutes(5)));
        yield* sql`
          UPDATE auth_sessions
          SET expires_at = ${past}
          WHERE session_id = ${expiredSessionId}
        `;

        const expiredErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-expired-session",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(expiredErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(expiredErr)) {
          assert.strictEqual(expiredErr.code, "session_expired");
        }

        // 4. Per-run initiator explicitly revoked
        const activeSessionId = AuthSessionId.make("sess_active_run_revoked");
        const activeSession = yield* createLiveSession({ sessionId: activeSessionId });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-explicitly-revoked",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session: activeSession,
        });
        const revokedRecord = yield* initiators.revoke({
          runId: "run-explicitly-revoked",
          reason: "Operator halted unattended merge",
        });
        assert.isDefined(revokedRecord.revokedAt);

        const runRevokedErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-explicitly-revoked",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(runRevokedErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(runRevokedErr)) {
          assert.strictEqual(runRevokedErr.code, "initiator_revoked");
        }

        assert.strictEqual(runActionCalls.length, 0);
      }),
    ),
);

it.effect("blocks merge on head SHA drift, missing headSha, or short SHA prefix", () =>
  withHarness({}, ({ runActionCalls, setDetail, createLiveSession, enableDefaultPolicy }) =>
    Effect.gen(function* () {
      const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
      const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;

      const session = yield* createLiveSession();
      yield* enableDefaultPolicy();
      yield* initiators.recordFromVerifiedSession({
        runId: "run-sha-drift",
        workflow: "prd-discussion",
        projectId: PROJECT_ID,
        mode: "full_auto",
        session,
      });

      // Remote PR moved to a newer commit after review
      setDetail(makeDetail({ headSha: DRIFTED_SHA }));
      const driftErr = failureOf(
        yield* mergeAuth
          .executeAuthorizedMerge({
            runId: "run-sha-drift",
            workflow: "prd-discussion",
            pullRequest: pullRequestAddress,
            expectedHeadSha: REVIEWED_SHA,
          })
          .pipe(Effect.exit),
      );
      assert.isTrue(WorkflowMergeAuth.isWorkflowMergeHeadShaDriftError(driftErr));
      if (WorkflowMergeAuth.isWorkflowMergeHeadShaDriftError(driftErr)) {
        assert.strictEqual(driftErr.expectedHeadSha, REVIEWED_SHA);
        assert.strictEqual(driftErr.actualHeadSha, DRIFTED_SHA);
      }

      // Short prefix attempt rejected even when prefix matches
      setDetail(makeDetail({ headSha: REVIEWED_SHA }));
      const prefixErr = failureOf(
        yield* mergeAuth
          .executeAuthorizedMerge({
            runId: "run-sha-drift",
            workflow: "prd-discussion",
            pullRequest: pullRequestAddress,
            expectedHeadSha: REVIEWED_SHA.slice(0, 8),
          })
          .pipe(Effect.exit),
      );
      assert.isTrue(WorkflowMergeAuth.isWorkflowMergeHeadShaDriftError(prefixErr));

      // Missing headSha on PR detail rejected
      const detailWithoutHead = makeDetail();
      delete (detailWithoutHead as { headSha?: string }).headSha;
      setDetail(detailWithoutHead);
      const missingShaErr = failureOf(
        yield* mergeAuth
          .executeAuthorizedMerge({
            runId: "run-sha-drift",
            workflow: "prd-discussion",
            pullRequest: pullRequestAddress,
            expectedHeadSha: REVIEWED_SHA,
          })
          .pipe(Effect.exit),
      );
      assert.isTrue(WorkflowMergeAuth.isWorkflowMergeHeadShaDriftError(missingShaErr));

      assert.strictEqual(runActionCalls.length, 0);
    }),
  ),
);

it.effect(
  "forces manual confirmation downgrade for non-atomic forges (cursor-origin, bitbucket, azure-devops, gitlab rebase)",
  () =>
    withHarness({}, ({ runActionCalls, setDetail, createLiveSession, enableDefaultPolicy }) =>
      Effect.gen(function* () {
        const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;

        const session = yield* createLiveSession();
        yield* enableDefaultPolicy({
          allowedMergeMethods: ["merge", "squash", "rebase"],
        });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-non-atomic",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session,
        });

        const downgradedCases = [
          { provider: "cursor-origin", mergeMethod: "merge" as const },
          { provider: "bitbucket", mergeMethod: "squash" as const },
          { provider: "azure-devops", mergeMethod: "merge" as const },
          { provider: "gitlab", mergeMethod: "rebase" as const },
        ];

        for (const testCase of downgradedCases) {
          setDetail(
            makeDetail({
              provider: SourceControlProviderKind.make(testCase.provider),
            }),
          );
          const err = failureOf(
            yield* mergeAuth
              .executeAuthorizedMerge({
                runId: "run-non-atomic",
                workflow: "prd-discussion",
                pullRequest: pullRequestAddress,
                expectedHeadSha: REVIEWED_SHA,
                mergeMethod: testCase.mergeMethod,
              })
              .pipe(Effect.exit),
          );
          assert.isTrue(WorkflowMergeAuth.isWorkflowMergeManualConfirmationRequiredError(err));
          if (WorkflowMergeAuth.isWorkflowMergeManualConfirmationRequiredError(err)) {
            assert.strictEqual(err.requireManualConfirmation, true);
            assert.strictEqual(err.provider, testCase.provider);
            assert.strictEqual(err.mergeMethod, testCase.mergeMethod);
          }
        }

        assert.strictEqual(runActionCalls.length, 0);

        // GitLab squash DOES support atomic --sha and succeeds
        setDetail(
          makeDetail({
            provider: SourceControlProviderKind.make("gitlab"),
          }),
        );
        const gitlabResult = yield* mergeAuth.executeAuthorizedMerge({
          runId: "run-non-atomic",
          workflow: "prd-discussion",
          pullRequest: pullRequestAddress,
          expectedHeadSha: REVIEWED_SHA,
          mergeMethod: "squash",
        });
        assert.strictEqual(gitlabResult.provider, "gitlab");
        assert.strictEqual(runActionCalls.length, 1);
        assert.strictEqual(runActionCalls[0]!.expectedHeadSha, REVIEWED_SHA);
      }),
    ),
);

it.effect(
  "blocks unauthorized triggers: missing initiator, manual mode, forged/tampered store records, re-binding, missing scopes, peer-link, cross-project/workflow, and disabled/tampered project policy",
  () =>
    withHarness({}, ({ runActionCalls, setDetail, createLiveSession, enableDefaultPolicy }) =>
      Effect.gen(function* () {
        const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;
        const keyValues = yield* StepServices.KeyValues;

        const session = yield* createLiveSession();
        yield* enableDefaultPolicy();

        // 1. Missing initiator (e.g. webhook-triggered run)
        const missingErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-unrecorded",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(missingErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(missingErr)) {
          assert.strictEqual(missingErr.code, "initiator_missing");
        }

        // 2. Manual-mode run cannot escalate to unattended merge
        yield* initiators.recordFromVerifiedSession({
          runId: "run-manual-mode",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "manual",
          session,
        });
        const manualErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-manual-mode",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(manualErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(manualErr)) {
          assert.strictEqual(manualErr.code, "mode_not_full_auto");
        }

        // 3. Re-binding an already-bound runId is rejected
        const rebindErr = failureOf(
          yield* initiators
            .recordFromVerifiedSession({
              runId: "run-manual-mode",
              workflow: "prd-discussion",
              projectId: PROJECT_ID,
              mode: "full_auto",
              session,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowInitiatorStore.isWorkflowInitiatorAlreadyBoundError(rebindErr));

        // 4. Direct workflow_store tampering to flip mode from manual -> full_auto fails HMAC
        const rawInitiator = yield* keyValues.get(
          WorkflowInitiatorStore.initiatorStorageKey("run-manual-mode"),
        );
        assert.isDefined(rawInitiator);
        const initiatorEnvelope = JSON.parse(rawInitiator!) as {
          version: number;
          recordJson: string;
          signature: string;
        };
        const mutatedRecordJson = initiatorEnvelope.recordJson.replace(
          '"mode":"manual"',
          '"mode":"full_auto"',
        );
        assert.notStrictEqual(mutatedRecordJson, initiatorEnvelope.recordJson);
        yield* keyValues.set(
          WorkflowInitiatorStore.initiatorStorageKey("run-manual-mode"),
          JSON.stringify({ ...initiatorEnvelope, recordJson: mutatedRecordJson }),
        );
        const tamperedInitiatorErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-manual-mode",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(tamperedInitiatorErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(tamperedInitiatorErr)) {
          assert.strictEqual(tamperedInitiatorErr.code, "initiator_tampered");
        }

        // 5. Session lacking source-control:write cannot bind full_auto
        const operateOnlySession = yield* createLiveSession({
          sessionId: AuthSessionId.make("sess_operate_only"),
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });
        const insufficientScopeErr = failureOf(
          yield* initiators
            .recordFromVerifiedSession({
              runId: "run-no-sc-write",
              workflow: "prd-discussion",
              projectId: PROJECT_ID,
              mode: "full_auto",
              session: operateOnlySession,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(
          WorkflowInitiatorStore.isWorkflowInitiatorValidationError(insufficientScopeErr),
        );
        if (WorkflowInitiatorStore.isWorkflowInitiatorValidationError(insufficientScopeErr)) {
          assert.strictEqual(insufficientScopeErr.code, "insufficient_scopes");
        }

        // 6. Peer-link session cannot bind full_auto
        const peerLinkErr = failureOf(
          yield* initiators
            .recordFromVerifiedSession({
              runId: "run-peer-link",
              workflow: "prd-discussion",
              projectId: PROJECT_ID,
              mode: "full_auto",
              session: { ...session, peerLink: true },
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowInitiatorStore.isWorkflowInitiatorValidationError(peerLinkErr));
        if (WorkflowInitiatorStore.isWorkflowInitiatorValidationError(peerLinkErr)) {
          assert.strictEqual(peerLinkErr.code, "peer_link_forbidden");
        }

        // 7. Cross-workflow and cross-project mismatch blocked
        yield* initiators.recordFromVerifiedSession({
          runId: "run-scoped",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session,
        });
        const wfMismatchErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "other-workflow",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(wfMismatchErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(wfMismatchErr)) {
          assert.strictEqual(wfMismatchErr.code, "workflow_mismatch");
        }

        setDetail(makeDetail({ projectId: OTHER_PROJECT_ID }));
        const projectMismatchErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "prd-discussion",
              pullRequest: { ...pullRequestAddress, projectId: OTHER_PROJECT_ID },
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(projectMismatchErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(projectMismatchErr)) {
          assert.strictEqual(projectMismatchErr.code, "project_mismatch");
        }
        setDetail(makeDetail());

        // 8. Disabling full_auto mid-run immediately blocks merge
        yield* enableDefaultPolicy({ allowFullAuto: false });
        const disabledErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(disabledErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(disabledErr)) {
          assert.strictEqual(disabledErr.code, "project_policy_disabled");
        }

        // 9. Tampering with project policy in workflow_store fails HMAC verification
        const rawPolicy = yield* keyValues.get(
          WorkflowMergeAuth.projectAutoMergePolicyKey(PROJECT_ID),
        );
        assert.isDefined(rawPolicy);
        const policyEnvelope = JSON.parse(rawPolicy!) as {
          version: number;
          policyJson: string;
          signature: string;
        };
        const mutatedPolicyJson = policyEnvelope.policyJson.replace(
          '"allowFullAuto":false',
          '"allowFullAuto":true',
        );
        assert.notStrictEqual(mutatedPolicyJson, policyEnvelope.policyJson);
        yield* keyValues.set(
          WorkflowMergeAuth.projectAutoMergePolicyKey(PROJECT_ID),
          JSON.stringify({ ...policyEnvelope, policyJson: mutatedPolicyJson }),
        );
        const tamperedPolicyErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergePolicyTamperedError(tamperedPolicyErr));
        if (WorkflowMergeAuth.isWorkflowMergePolicyTamperedError(tamperedPolicyErr)) {
          assert.strictEqual(tamperedPolicyErr.reason, "invalid_signature");
        }

        // 10. Base branch outside policy allowlist & local-cli denied unless explicitly enabled
        yield* enableDefaultPolicy({
          allowFullAuto: true,
          allowLocalCliInitiator: false,
          allowedBaseBranches: ["main"],
        });
        setDetail(makeDetail({ baseBranch: "release/prod" }));
        const branchErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(branchErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(branchErr)) {
          assert.strictEqual(branchErr.code, "base_branch_not_allowed");
        }

        setDetail(makeDetail());
        yield* initiators.record({
          runId: "run-local-cli",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          initiator: {
            principalType: "local-cli",
            subject: "local:operator",
            label: "t3 CLI",
            grantedScopes: [AuthOrchestrationOperateScope, AuthSourceControlWriteScope],
          },
        });
        const cliDeniedErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-local-cli",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(cliDeniedErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(cliDeniedErr)) {
          assert.strictEqual(cliDeniedErr.code, "local_cli_not_allowed");
        }

        // Deleted policy defaults to fail-closed
        yield* mergeAuth.deleteProjectPolicy(PROJECT_ID);
        assert.isTrue(Option.isNone(yield* mergeAuth.getProjectPolicy(PROJECT_ID)));
        const absentPolicyErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-scoped",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeAuthorizationError(absentPolicyErr));
        if (WorkflowMergeAuth.isWorkflowMergeAuthorizationError(absentPolicyErr)) {
          assert.strictEqual(absentPolicyErr.code, "project_policy_disabled");
        }

        assert.strictEqual(runActionCalls.length, 0);
      }),
    ),
);

it.effect(
  "blocks merge when trusted health checks fail, are neutral/skipped/placeholder, have pending approvals, or PR is draft/conflicting",
  () =>
    withHarness({}, ({ runActionCalls, setDetail, createLiveSession, enableDefaultPolicy }) =>
      Effect.gen(function* () {
        const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
        const mergeAuth = yield* WorkflowMergeAuth.WorkflowMergeAuth;

        const session = yield* createLiveSession();
        yield* enableDefaultPolicy({
          trustedHealthChecks: {
            requiredCheckNames: ["ci/typecheck", "ci/unit-tests"],
            requireHostRequiredChecks: true,
            requireAtLeastOnePassingCheck: true,
            requireNoWorkflowApprovalsPending: true,
            rejectDraft: true,
            requireMergeable: true,
            requireNoOtherFailingChecks: false,
          },
        });
        yield* initiators.recordFromVerifiedSession({
          runId: "run-health",
          workflow: "prd-discussion",
          projectId: PROJECT_ID,
          mode: "full_auto",
          session,
        });

        const healthCases: ReadonlyArray<{
          readonly label: string;
          readonly detail: PullRequestDetail;
          readonly expectedCode: WorkflowMergeAuth.WorkflowMergeHealthCheckCode;
        }> = [
          {
            label: "required check missing",
            detail: makeDetail({
              checks: [makeCheck("ci/typecheck", "success", { required: true })],
            }),
            expectedCode: "required_checks_missing",
          },
          {
            label: "required check neutral must not pass",
            detail: makeDetail({
              checks: [
                makeCheck("ci/typecheck", "success", { required: true }),
                makeCheck("ci/unit-tests", "neutral", { required: true }),
              ],
            }),
            expectedCode: "required_checks_not_passing",
          },
          {
            label: "required check skipped must not pass",
            detail: makeDetail({
              checks: [
                makeCheck("ci/typecheck", "success", { required: true }),
                makeCheck("ci/unit-tests", "skipped", { required: true }),
              ],
            }),
            expectedCode: "required_checks_not_passing",
          },
          {
            label: "required check pending",
            detail: makeDetail({
              checks: [
                makeCheck("ci/typecheck", "success", { required: true }),
                makeCheck("ci/unit-tests", "pending", { required: true }),
              ],
            }),
            expectedCode: "required_checks_not_passing",
          },
          {
            label: "placeholder success check does not satisfy required check",
            detail: makeDetail({
              checks: [
                makeCheck("ci/typecheck", "success", { required: true }),
                makeCheck("ci/unit-tests", "success", { required: true, placeholder: true }),
              ],
            }),
            expectedCode: "required_checks_missing",
          },
          {
            label: "host-required check failing",
            detail: makeDetail({
              checks: [
                makeCheck("ci/typecheck", "success", { required: true }),
                makeCheck("ci/unit-tests", "success", { required: true }),
                makeCheck("security/codeql", "failure", { required: true }),
              ],
            }),
            expectedCode: "host_required_checks_not_passing",
          },
          {
            label: "workflow approvals pending",
            detail: makeDetail({
              workflowApprovalsRequired: 1,
            }),
            expectedCode: "workflow_approvals_pending",
          },
          {
            label: "draft pull request",
            detail: makeDetail({ isDraft: true }),
            expectedCode: "pull_request_is_draft",
          },
          {
            label: "conflicting pull request",
            detail: makeDetail({ mergeability: "conflicting" }),
            expectedCode: "pull_request_not_mergeable",
          },
          {
            label: "closed pull request",
            detail: makeDetail({ state: "closed" }),
            expectedCode: "pull_request_not_open",
          },
        ];

        for (const testCase of healthCases) {
          setDetail(testCase.detail);
          const err = failureOf(
            yield* mergeAuth
              .executeAuthorizedMerge({
                runId: "run-health",
                workflow: "prd-discussion",
                pullRequest: pullRequestAddress,
                expectedHeadSha: REVIEWED_SHA,
              })
              .pipe(Effect.exit),
          );
          assert.isTrue(
            WorkflowMergeAuth.isWorkflowMergeHealthCheckFailedError(err),
            `Expected health check error for ${testCase.label}`,
          );
          if (WorkflowMergeAuth.isWorkflowMergeHealthCheckFailedError(err)) {
            assert.strictEqual(err.code, testCase.expectedCode, `Mismatch for ${testCase.label}`);
          }
        }

        // Zero passing checks blocked even when requiredCheckNames is empty
        yield* enableDefaultPolicy({
          trustedHealthChecks: {
            requiredCheckNames: [],
            requireAtLeastOnePassingCheck: true,
          },
        });
        setDetail(makeDetail({ checks: [] }));
        const noChecksErr = failureOf(
          yield* mergeAuth
            .executeAuthorizedMerge({
              runId: "run-health",
              workflow: "prd-discussion",
              pullRequest: pullRequestAddress,
              expectedHeadSha: REVIEWED_SHA,
            })
            .pipe(Effect.exit),
        );
        assert.isTrue(WorkflowMergeAuth.isWorkflowMergeHealthCheckFailedError(noChecksErr));
        if (WorkflowMergeAuth.isWorkflowMergeHealthCheckFailedError(noChecksErr)) {
          assert.strictEqual(noChecksErr.code, "no_passing_checks");
        }

        assert.strictEqual(runActionCalls.length, 0);
      }),
    ),
);
