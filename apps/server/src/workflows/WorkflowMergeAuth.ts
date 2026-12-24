import {
  AuthEnvironmentScopes,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  IsoDateTime,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { type PullRequestDetail, PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Mac from "effect/crypto/Mac";

import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import {
  getAtomicMergeCapability,
  isExactHeadShaMatch,
  normalizeExpectedHeadSha,
} from "./atomicMergeCapability.ts";
import * as StepServices from "./stepServices.ts";
import {
  type PullRequestAddress,
  WorkflowForge,
  type WorkflowForgeError,
} from "./WorkflowForge.ts";
import * as WorkflowInitiatorStore from "./WorkflowInitiatorStore.ts";

/** Reserved server-internal prefix for project auto-merge policies. */
const PROJECT_AUTO_MERGE_POLICY_KEY_PREFIX = "t3-internal/project-auto-merge-policy/";

export const UnattendedMergeAction = Schema.Literals(["merge", "enable-auto-merge"]);
export type UnattendedMergeAction = typeof UnattendedMergeAction.Type;

export const TrustedHealthCheckPolicy = Schema.Struct({
  requiredCheckNames: Schema.Array(TrimmedNonEmptyString),
  requireHostRequiredChecks: Schema.Boolean,
  requireAtLeastOnePassingCheck: Schema.Boolean,
  requireNoWorkflowApprovalsPending: Schema.Boolean,
  rejectDraft: Schema.Boolean,
  requireMergeable: Schema.Boolean,
  requireNoOtherFailingChecks: Schema.Boolean,
});
export type TrustedHealthCheckPolicy = typeof TrustedHealthCheckPolicy.Type;

const DEFAULT_TRUSTED_HEALTH_CHECK_POLICY: TrustedHealthCheckPolicy = {
  requiredCheckNames: [],
  requireHostRequiredChecks: true,
  requireAtLeastOnePassingCheck: true,
  requireNoWorkflowApprovalsPending: true,
  rejectDraft: true,
  requireMergeable: true,
  requireNoOtherFailingChecks: false,
};

export const ProjectAutoMergePolicy = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  projectId: ProjectId,
  allowFullAuto: Schema.Boolean,
  allowLocalCliInitiator: Schema.Boolean,
  allowedWorkflows: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  allowedBaseBranches: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  allowedMergeMethods: Schema.optional(Schema.Array(PullRequestMergeMethod)),
  trustedHealthChecks: TrustedHealthCheckPolicy,
  updatedAt: IsoDateTime,
});
export type ProjectAutoMergePolicy = typeof ProjectAutoMergePolicy.Type;

export interface SetProjectAutoMergePolicyInput {
  readonly projectId: ProjectId;
  readonly allowFullAuto: boolean;
  readonly allowLocalCliInitiator?: boolean | undefined;
  readonly allowedWorkflows?: ReadonlyArray<string> | undefined;
  readonly allowedBaseBranches?: ReadonlyArray<string> | undefined;
  readonly allowedMergeMethods?: ReadonlyArray<PullRequestMergeMethod> | undefined;
  readonly trustedHealthChecks?: Partial<TrustedHealthCheckPolicy> | undefined;
}

export interface LiveAuthSessionState {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly scopes: AuthEnvironmentScopes;
  readonly expiresAt: DateTime.Utc;
  readonly revokedAt: DateTime.Utc | null;
}

export interface AuthorizedMergeRequest {
  readonly runId: string;
  readonly workflow: string;
  readonly pullRequest: PullRequestAddress;
  readonly expectedHeadSha: string;
  readonly action?: UnattendedMergeAction | undefined;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
}

export interface VerifiedMergeContext {
  readonly runId: string;
  readonly workflow: string;
  readonly projectId: ProjectId;
  readonly provider: string;
  readonly action: UnattendedMergeAction;
  readonly mergeMethod: PullRequestMergeMethod;
  readonly verifiedHeadSha: string;
  readonly pullRequestUrl: string;
  readonly initiatorSubject: string;
  readonly initiatorSessionId?: AuthSessionId | undefined;
  readonly verifiedAt: string;
  readonly passingRequiredChecks: ReadonlyArray<string>;
}

const SignedPolicyEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  policyJson: Schema.String,
  signature: TrimmedNonEmptyString,
});

const decodePolicyEnvelopeJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(SignedPolicyEnvelope),
);
const encodePolicyEnvelopeJson = Schema.encodeSync(Schema.fromJsonString(SignedPolicyEnvelope));
const decodePolicyJson = Schema.decodeUnknownResult(Schema.fromJsonString(ProjectAutoMergePolicy));
const encodePolicyJson = Schema.encodeSync(Schema.fromJsonString(ProjectAutoMergePolicy));

export class WorkflowMergeManualConfirmationRequiredError extends Schema.TaggedError<WorkflowMergeManualConfirmationRequiredError>()(
  "WorkflowMergeManualConfirmationRequiredError",
  {
    provider: Schema.String,
    action: UnattendedMergeAction,
    mergeMethod: PullRequestMergeMethod,
    requireManualConfirmation: Schema.Literal(true),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WorkflowMergeHeadShaDriftError extends Schema.TaggedError<WorkflowMergeHeadShaDriftError>()(
  "WorkflowMergeHeadShaDriftError",
  {
    expectedHeadSha: Schema.String,
    actualHeadSha: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.optional(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const WorkflowMergeAuthorizationCode = Schema.Literals([
  "invalid_request",
  "initiator_missing",
  "initiator_tampered",
  "initiator_store_unavailable",
  "workflow_mismatch",
  "project_mismatch",
  "mode_not_full_auto",
  "initiator_revoked",
  "authorization_expired",
  "principal_not_eligible",
  "insufficient_scopes",
  "session_lookup_failed",
  "session_not_found",
  "session_revoked",
  "session_expired",
  "session_subject_mismatch",
  "scope_revoked",
  "project_policy_disabled",
  "local_cli_not_allowed",
  "workflow_not_allowed",
  "base_branch_not_allowed",
  "merge_method_not_allowed",
  "forge_action_forbidden",
  "policy_store_error",
]);
export type WorkflowMergeAuthorizationCode = typeof WorkflowMergeAuthorizationCode.Type;

export class WorkflowMergeAuthorizationError extends Schema.TaggedError<WorkflowMergeAuthorizationError>()(
  "WorkflowMergeAuthorizationError",
  {
    code: WorkflowMergeAuthorizationCode,
    runId: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const WorkflowMergeHealthCheckCode = Schema.Literals([
  "pull_request_not_open",
  "pull_request_is_draft",
  "pull_request_not_mergeable",
  "workflow_approvals_pending",
  "required_checks_missing",
  "required_checks_not_passing",
  "host_required_checks_not_passing",
  "other_checks_failing",
  "no_passing_checks",
]);
export type WorkflowMergeHealthCheckCode = typeof WorkflowMergeHealthCheckCode.Type;

export class WorkflowMergeHealthCheckFailedError extends Schema.TaggedError<WorkflowMergeHealthCheckFailedError>()(
  "WorkflowMergeHealthCheckFailedError",
  {
    code: WorkflowMergeHealthCheckCode,
    pullRequestUrl: Schema.String,
    missingChecks: Schema.Array(Schema.String),
    failingChecks: Schema.Array(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WorkflowMergePolicyTamperedError extends Schema.TaggedError<WorkflowMergePolicyTamperedError>()(
  "WorkflowMergePolicyTamperedError",
  {
    projectId: Schema.String,
    reason: Schema.Literals([
      "malformed_envelope",
      "invalid_signature",
      "malformed_policy",
      "project_id_mismatch",
    ]),
  },
) {
  override get message(): string {
    return `Project auto-merge policy for ${this.projectId} failed integrity verification (${this.reason}).`;
  }
}

export const isWorkflowMergeManualConfirmationRequiredError = Schema.is(
  WorkflowMergeManualConfirmationRequiredError,
);
export const isWorkflowMergeHeadShaDriftError = Schema.is(WorkflowMergeHeadShaDriftError);
export const isWorkflowMergeAuthorizationError = Schema.is(WorkflowMergeAuthorizationError);
export const isWorkflowMergeHealthCheckFailedError = Schema.is(WorkflowMergeHealthCheckFailedError);
export const isWorkflowMergePolicyTamperedError = Schema.is(WorkflowMergePolicyTamperedError);

export type WorkflowMergeError =
  | WorkflowMergeManualConfirmationRequiredError
  | WorkflowMergeHeadShaDriftError
  | WorkflowMergeAuthorizationError
  | WorkflowMergeHealthCheckFailedError
  | WorkflowMergePolicyTamperedError
  | WorkflowForgeError;

export const projectAutoMergePolicyKey = (projectId: ProjectId) =>
  `${PROJECT_AUTO_MERGE_POLICY_KEY_PREFIX}${projectId}`;

export class WorkflowMergeSessionVerifier extends Context.Service<
  WorkflowMergeSessionVerifier,
  {
    readonly getSession: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<Option.Option<LiveAuthSessionState>, WorkflowMergeAuthorizationError>;
  }
>()("t3/workflows/WorkflowMergeAuth/WorkflowMergeSessionVerifier") {}

export const layerSessionVerifier: Layer.Layer<
  WorkflowMergeSessionVerifier,
  never,
  AuthSessions.AuthSessionRepository
> = Layer.effect(
  WorkflowMergeSessionVerifier,
  Effect.gen(function* () {
    const authSessions = yield* AuthSessions.AuthSessionRepository;
    return WorkflowMergeSessionVerifier.of({
      getSession: Effect.fn("WorkflowMergeSessionVerifier.getSession")(function* (sessionId) {
        const record = yield* authSessions.getById({ sessionId }).pipe(
          Effect.mapError(
            (cause) =>
              new WorkflowMergeAuthorizationError({
                code: "session_lookup_failed",
                reason: "Could not verify initiator session against live session store.",
                cause,
              }),
          ),
        );
        return Option.map(record, (session): LiveAuthSessionState => ({
          sessionId: session.sessionId,
          subject: session.subject,
          scopes: session.scopes,
          expiresAt: session.expiresAt,
          revokedAt: session.revokedAt,
        }));
      }),
    });
  }),
);

const evaluateTrustedHealthChecks = Effect.fn("WorkflowMergeAuth.evaluateTrustedHealthChecks")(
  function* (
    detail: Pick<
      PullRequestDetail,
      "state" | "isDraft" | "mergeability" | "checks" | "workflowApprovalsRequired" | "url"
    >,
    policy: TrustedHealthCheckPolicy,
  ) {
    if (detail.state !== "open") {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "pull_request_not_open",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: [],
        reason: `Pull request is ${detail.state}, not open.`,
      });
    }
    if (policy.rejectDraft && detail.isDraft) {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "pull_request_is_draft",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: [],
        reason: "Draft pull requests cannot be auto-merged.",
      });
    }
    if (policy.requireMergeable && detail.mergeability !== "mergeable") {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "pull_request_not_mergeable",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: [],
        reason: `Pull request mergeability is ${detail.mergeability}, not mergeable.`,
      });
    }
    if (policy.requireNoWorkflowApprovalsPending && (detail.workflowApprovalsRequired ?? 0) > 0) {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "workflow_approvals_pending",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: [],
        reason: `Pull request still requires ${detail.workflowApprovalsRequired} workflow approval(s).`,
      });
    }

    const realChecks = detail.checks.filter((check) => check.placeholder !== true);
    const checksByName = new Map<string, Array<(typeof realChecks)[number]>>();
    for (const check of realChecks) {
      const existing = checksByName.get(check.name);
      if (existing === undefined) {
        checksByName.set(check.name, [check]);
      } else {
        existing.push(check);
      }
    }

    const requiredNames = [
      ...new Set(
        policy.requiredCheckNames.map((name) => name.trim()).filter((name) => name.length > 0),
      ),
    ];
    const missingChecks: Array<string> = [];
    const failingRequiredChecks: Array<string> = [];
    const passingRequiredChecks: Array<string> = [];

    for (const requiredName of requiredNames) {
      const matching = checksByName.get(requiredName);
      if (matching === undefined || matching.length === 0) {
        missingChecks.push(requiredName);
        continue;
      }
      // Require literal "success" on every matching run; neutral and skipped do not satisfy required checks.
      if (matching.every((check) => check.status === "success")) {
        passingRequiredChecks.push(requiredName);
      } else {
        failingRequiredChecks.push(requiredName);
      }
    }

    if (missingChecks.length > 0) {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "required_checks_missing",
        pullRequestUrl: detail.url,
        missingChecks,
        failingChecks: failingRequiredChecks,
        reason: `Missing required trusted health checks: ${missingChecks.join(", ")}.`,
      });
    }
    if (failingRequiredChecks.length > 0) {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "required_checks_not_passing",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: failingRequiredChecks,
        reason: `Required trusted health checks did not pass: ${failingRequiredChecks.join(", ")}.`,
      });
    }

    if (policy.requireHostRequiredChecks) {
      const hostRequiredChecks = realChecks.filter((check) => check.required === true);
      const failingHostChecks = [
        ...new Set(
          hostRequiredChecks
            .filter((check) => check.status !== "success")
            .map((check) => check.name),
        ),
      ];
      if (failingHostChecks.length > 0) {
        return yield* new WorkflowMergeHealthCheckFailedError({
          code: "host_required_checks_not_passing",
          pullRequestUrl: detail.url,
          missingChecks: [],
          failingChecks: failingHostChecks,
          reason: `Host-required checks did not pass: ${failingHostChecks.join(", ")}.`,
        });
      }
      for (const check of hostRequiredChecks) {
        if (!passingRequiredChecks.includes(check.name)) {
          passingRequiredChecks.push(check.name);
        }
      }
    }

    if (policy.requireNoOtherFailingChecks) {
      const otherFailing = [
        ...new Set(
          realChecks
            .filter(
              (check) =>
                check.status === "failure" ||
                check.status === "cancelled" ||
                check.status === "action-required",
            )
            .map((check) => check.name),
        ),
      ];
      if (otherFailing.length > 0) {
        return yield* new WorkflowMergeHealthCheckFailedError({
          code: "other_checks_failing",
          pullRequestUrl: detail.url,
          missingChecks: [],
          failingChecks: otherFailing,
          reason: `Pull request has failing checks: ${otherFailing.join(", ")}.`,
        });
      }
    }

    if (
      policy.requireAtLeastOnePassingCheck &&
      !realChecks.some((check) => check.status === "success")
    ) {
      return yield* new WorkflowMergeHealthCheckFailedError({
        code: "no_passing_checks",
        pullRequestUrl: detail.url,
        missingChecks: [],
        failingChecks: [],
        reason: "Pull request has no passing health checks.",
      });
    }

    return passingRequiredChecks;
  },
);

export class WorkflowMergeAuth extends Context.Service<
  WorkflowMergeAuth,
  {
    readonly setProjectPolicy: (
      input: SetProjectAutoMergePolicyInput,
    ) => Effect.Effect<ProjectAutoMergePolicy, WorkflowMergeAuthorizationError>;
    readonly getProjectPolicy: (
      projectId: ProjectId,
    ) => Effect.Effect<
      Option.Option<ProjectAutoMergePolicy>,
      WorkflowMergePolicyTamperedError | WorkflowMergeAuthorizationError
    >;
    readonly deleteProjectPolicy: (
      projectId: ProjectId,
    ) => Effect.Effect<void, WorkflowMergeAuthorizationError>;
    readonly verifyUnattendedMerge: (
      input: AuthorizedMergeRequest,
    ) => Effect.Effect<VerifiedMergeContext, WorkflowMergeError>;
    readonly executeAuthorizedMerge: (
      input: AuthorizedMergeRequest,
    ) => Effect.Effect<VerifiedMergeContext, WorkflowMergeError>;
  }
>()("t3/workflows/WorkflowMergeAuth") {}

const normalizeStringList = (
  values: ReadonlyArray<string> | undefined,
): ReadonlyArray<typeof TrimmedNonEmptyString.Type> | undefined =>
  values === undefined
    ? undefined
    : [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))].map(
        (value) => TrimmedNonEmptyString.make(value),
      );

const hasRequiredMergeScopes = (scopes: ReadonlyArray<string>): boolean => {
  const scopeSet = new Set(scopes);
  return scopeSet.has(AuthOrchestrationOperateScope) && scopeSet.has(AuthSourceControlWriteScope);
};

const makeWithSigner = <SignerError>(
  initiators: WorkflowInitiatorStore.WorkflowInitiatorStore["Service"],
  forge: WorkflowForge["Service"],
  keyValues: StepServices.KeyValues["Service"],
  sessionVerifier: WorkflowMergeSessionVerifier["Service"],
  policySigner: PayloadSigner.PayloadSigner<SignerError>,
): WorkflowMergeAuth["Service"] => {
  const setProjectPolicy = Effect.fn("WorkflowMergeAuth.setProjectPolicy")(function* (
    input: SetProjectAutoMergePolicyInput,
  ) {
    const now = yield* DateTime.now;
    const health = input.trustedHealthChecks;
    const requiredCheckNames = normalizeStringList(health?.requiredCheckNames) ?? [];
    const allowedWorkflows = normalizeStringList(input.allowedWorkflows);
    const allowedBaseBranches = normalizeStringList(input.allowedBaseBranches);
    const allowedMergeMethods =
      input.allowedMergeMethods === undefined ? undefined : [...new Set(input.allowedMergeMethods)];

    const policy: ProjectAutoMergePolicy = {
      schemaVersion: 1,
      projectId: input.projectId,
      allowFullAuto: input.allowFullAuto,
      allowLocalCliInitiator: input.allowLocalCliInitiator ?? false,
      ...(allowedWorkflows === undefined ? {} : { allowedWorkflows }),
      ...(allowedBaseBranches === undefined ? {} : { allowedBaseBranches }),
      ...(allowedMergeMethods === undefined ? {} : { allowedMergeMethods }),
      trustedHealthChecks: {
        requiredCheckNames,
        requireHostRequiredChecks:
          health?.requireHostRequiredChecks ??
          DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.requireHostRequiredChecks,
        requireAtLeastOnePassingCheck:
          health?.requireAtLeastOnePassingCheck ??
          DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.requireAtLeastOnePassingCheck,
        requireNoWorkflowApprovalsPending:
          health?.requireNoWorkflowApprovalsPending ??
          DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.requireNoWorkflowApprovalsPending,
        rejectDraft: health?.rejectDraft ?? DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.rejectDraft,
        requireMergeable:
          health?.requireMergeable ?? DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.requireMergeable,
        requireNoOtherFailingChecks:
          health?.requireNoOtherFailingChecks ??
          DEFAULT_TRUSTED_HEALTH_CHECK_POLICY.requireNoOtherFailingChecks,
      },
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
    };

    const policyJson = encodePolicyJson(policy);
    const signature = yield* policySigner.sign(policyJson).pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowMergeAuthorizationError({
            code: "policy_store_error",
            projectId: input.projectId,
            reason: "Failed to sign project auto-merge policy.",
            cause,
          }),
      ),
    );
    const envelopeJson = encodePolicyEnvelopeJson({
      version: 1,
      policyJson,
      signature: TrimmedNonEmptyString.make(signature),
    });
    yield* keyValues.set(projectAutoMergePolicyKey(input.projectId), envelopeJson);
    return policy;
  });

  const getProjectPolicy = Effect.fn("WorkflowMergeAuth.getProjectPolicy")(function* (
    projectId: ProjectId,
  ) {
    const raw = yield* keyValues.get(projectAutoMergePolicyKey(projectId));
    if (raw === undefined) return Option.none<ProjectAutoMergePolicy>();

    const parsedEnvelope = decodePolicyEnvelopeJson(raw);
    if (Result.isFailure(parsedEnvelope)) {
      return yield* new WorkflowMergePolicyTamperedError({
        projectId,
        reason: "malformed_envelope",
      });
    }
    const validSignature = yield* policySigner
      .verify(parsedEnvelope.success.policyJson, parsedEnvelope.success.signature)
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorkflowMergeAuthorizationError({
              code: "policy_store_error",
              projectId,
              reason: "Failed to verify project auto-merge policy signature.",
              cause,
            }),
        ),
      );
    if (!validSignature) {
      return yield* new WorkflowMergePolicyTamperedError({
        projectId,
        reason: "invalid_signature",
      });
    }
    const parsedPolicy = decodePolicyJson(parsedEnvelope.success.policyJson);
    if (Result.isFailure(parsedPolicy)) {
      return yield* new WorkflowMergePolicyTamperedError({
        projectId,
        reason: "malformed_policy",
      });
    }
    if (parsedPolicy.success.projectId !== projectId) {
      return yield* new WorkflowMergePolicyTamperedError({
        projectId,
        reason: "project_id_mismatch",
      });
    }
    return Option.some(parsedPolicy.success);
  });

  const deleteProjectPolicy = Effect.fn("WorkflowMergeAuth.deleteProjectPolicy")(function* (
    projectId: ProjectId,
  ) {
    yield* keyValues.delete(projectAutoMergePolicyKey(projectId));
  });

  const verifyUnattendedMerge = Effect.fn("WorkflowMergeAuth.verifyUnattendedMerge")(function* (
    input: AuthorizedMergeRequest,
  ) {
    const runId = input.runId.trim();
    const workflow = input.workflow.trim();
    if (runId.length === 0 || workflow.length === 0) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "invalid_request",
        runId: input.runId,
        reason: "Both runId and workflow are required for unattended merge verification.",
      });
    }
    const expectedHeadSha = normalizeExpectedHeadSha(input.expectedHeadSha);
    if (expectedHeadSha === undefined) {
      return yield* new WorkflowMergeHeadShaDriftError({
        expectedHeadSha: input.expectedHeadSha,
        actualHeadSha: null,
        reason: "expectedHeadSha must be a non-empty commit SHA.",
      });
    }

    const initiatorOption = yield* initiators.get(runId).pipe(
      Effect.catchTags({
        WorkflowInitiatorTamperedError: (cause) =>
          Effect.fail(
            new WorkflowMergeAuthorizationError({
              code: "initiator_tampered",
              runId,
              reason: cause.message,
              cause,
            }),
          ),
        WorkflowInitiatorStoreError: (cause) =>
          Effect.fail(
            new WorkflowMergeAuthorizationError({
              code: "initiator_store_unavailable",
              runId,
              reason: cause.message,
              cause,
            }),
          ),
      }),
    );

    if (Option.isNone(initiatorOption)) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "initiator_missing",
        runId,
        reason: `Workflow run ${runId} has no server-persisted initiator authorization record.`,
      });
    }

    const record = initiatorOption.value;
    if (record.workflow !== workflow) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "workflow_mismatch",
        runId,
        projectId: record.projectId,
        reason: `Initiator record is bound to workflow "${record.workflow}", not "${workflow}".`,
      });
    }
    if (record.mode !== "full_auto") {
      return yield* new WorkflowMergeAuthorizationError({
        code: "mode_not_full_auto",
        runId,
        projectId: record.projectId,
        reason: `Workflow run ${runId} was started in "${record.mode}" mode and cannot execute unattended merges.`,
      });
    }
    if (record.revokedAt !== undefined) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "initiator_revoked",
        runId,
        projectId: record.projectId,
        reason: `Unattended merge authorization for run ${runId} was revoked.`,
      });
    }

    const now = yield* DateTime.now;
    const nowMillis = DateTime.toEpochMillis(now);
    if (record.expiresAt !== undefined) {
      const expiresAtMillis = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAtMillis) || expiresAtMillis <= nowMillis) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "authorization_expired",
          runId,
          projectId: record.projectId,
          reason: `Initiator authorization for run ${runId} has expired.`,
        });
      }
    }

    if (record.initiator.peerLink === true) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "principal_not_eligible",
        runId,
        projectId: record.projectId,
        reason: "Peer-linked sessions cannot execute unattended merges.",
      });
    }
    if (!hasRequiredMergeScopes(record.initiator.grantedScopes)) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "insufficient_scopes",
        runId,
        projectId: record.projectId,
        reason:
          "Initiator authorization lacks required orchestration:operate or source-control:write scope.",
      });
    }

    if (record.initiator.principalType === "session") {
      const sessionId = record.initiator.sessionId;
      if (sessionId === undefined) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "session_not_found",
          runId,
          projectId: record.projectId,
          reason: "Session-backed initiator record is missing sessionId.",
        });
      }
      const liveSessionOption = yield* sessionVerifier.getSession(sessionId);
      if (Option.isNone(liveSessionOption)) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "session_not_found",
          runId,
          projectId: record.projectId,
          reason: "Initiator session no longer exists.",
        });
      }
      const liveSession = liveSessionOption.value;
      if (liveSession.revokedAt !== null) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "session_revoked",
          runId,
          projectId: record.projectId,
          reason: "Initiator session has been revoked.",
        });
      }
      if (DateTime.toEpochMillis(liveSession.expiresAt) <= nowMillis) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "session_expired",
          runId,
          projectId: record.projectId,
          reason: "Initiator session has expired.",
        });
      }
      if (liveSession.subject !== record.initiator.subject) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "session_subject_mismatch",
          runId,
          projectId: record.projectId,
          reason: "Live session subject no longer matches the recorded run initiator.",
        });
      }
      if (!hasRequiredMergeScopes(liveSession.scopes)) {
        return yield* new WorkflowMergeAuthorizationError({
          code: "scope_revoked",
          runId,
          projectId: record.projectId,
          reason:
            "Initiator session no longer holds required orchestration:operate and source-control:write scopes.",
        });
      }
    }

    // Read fresh PR state before checking project binding, policy, atomic capability, SHA, and checks.
    const detail = yield* forge.pullRequests.read(input.pullRequest);
    if (detail.projectId !== record.projectId) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "project_mismatch",
        runId,
        projectId: detail.projectId,
        reason: `Pull request belongs to project "${detail.projectId}", not initiator-bound project "${record.projectId}".`,
      });
    }

    const policyOption = yield* getProjectPolicy(detail.projectId);
    if (Option.isNone(policyOption) || policyOption.value.allowFullAuto !== true) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "project_policy_disabled",
        runId,
        projectId: detail.projectId,
        reason: `Project "${detail.projectId}" does not currently allow unattended full_auto merges.`,
      });
    }
    const policy = policyOption.value;

    if (record.initiator.principalType === "local-cli" && policy.allowLocalCliInitiator !== true) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "local_cli_not_allowed",
        runId,
        projectId: detail.projectId,
        reason: `Project "${detail.projectId}" policy does not allow local CLI initiators for unattended merges.`,
      });
    }
    if (
      policy.allowedWorkflows !== undefined &&
      !policy.allowedWorkflows.includes(record.workflow)
    ) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "workflow_not_allowed",
        runId,
        projectId: detail.projectId,
        reason: `Workflow "${record.workflow}" is not in project "${detail.projectId}" auto-merge allowlist.`,
      });
    }
    if (
      policy.allowedBaseBranches !== undefined &&
      !policy.allowedBaseBranches.includes(detail.baseBranch)
    ) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "base_branch_not_allowed",
        runId,
        projectId: detail.projectId,
        reason: `Target base branch "${detail.baseBranch}" is not allowed for unattended auto-merge.`,
      });
    }

    const action: UnattendedMergeAction = input.action ?? "merge";
    const mergeMethod: PullRequestMergeMethod = input.mergeMethod ?? "merge";
    if (
      policy.allowedMergeMethods !== undefined &&
      !policy.allowedMergeMethods.includes(mergeMethod)
    ) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "merge_method_not_allowed",
        runId,
        projectId: detail.projectId,
        reason: `Merge method "${mergeMethod}" is not allowed by project policy.`,
      });
    }

    const capability = getAtomicMergeCapability({
      provider: detail.provider,
      action,
      mergeMethod,
    });
    if (!capability.supported) {
      return yield* new WorkflowMergeManualConfirmationRequiredError({
        provider: detail.provider,
        action,
        mergeMethod,
        requireManualConfirmation: true,
        reason: capability.reason,
      });
    }

    if (
      !detail.capabilities.actions.includes(action) ||
      !detail.viewerPermissions.actions.includes(action)
    ) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "forge_action_forbidden",
        runId,
        projectId: detail.projectId,
        reason: `Current host credentials do not permit "${action}" on this pull request.`,
      });
    }
    if (
      !detail.capabilities.mergeMethods.includes(mergeMethod) ||
      detail.mergeCapabilities[mergeMethod] !== true
    ) {
      return yield* new WorkflowMergeAuthorizationError({
        code: "merge_method_not_allowed",
        runId,
        projectId: detail.projectId,
        reason: `Repository or host does not permit "${mergeMethod}" merges on this pull request.`,
      });
    }

    if (!isExactHeadShaMatch(detail.headSha, expectedHeadSha) || detail.headSha === undefined) {
      return yield* new WorkflowMergeHeadShaDriftError({
        expectedHeadSha,
        actualHeadSha: detail.headSha ?? null,
        pullRequestUrl: detail.url,
        reason: `Pull request head SHA drifted: expected ${expectedHeadSha}, found ${detail.headSha ?? "unknown"}.`,
      });
    }

    const passingRequiredChecks = yield* evaluateTrustedHealthChecks(
      detail,
      policy.trustedHealthChecks,
    );

    return {
      runId,
      workflow,
      projectId: detail.projectId,
      provider: detail.provider,
      action,
      mergeMethod,
      verifiedHeadSha: detail.headSha,
      pullRequestUrl: detail.url,
      initiatorSubject: record.initiator.subject,
      ...(record.initiator.sessionId === undefined
        ? {}
        : { initiatorSessionId: record.initiator.sessionId }),
      verifiedAt: DateTime.formatIso(now),
      passingRequiredChecks,
    };
  });

  const executeAuthorizedMerge = Effect.fn("WorkflowMergeAuth.executeAuthorizedMerge")(function* (
    input: AuthorizedMergeRequest,
  ) {
    const verified = yield* verifyUnattendedMerge(input);
    yield* forge.pullRequests.act(input.pullRequest, verified.action, {
      mergeMethod: verified.mergeMethod,
      expectedHeadSha: verified.verifiedHeadSha,
    });
    return verified;
  });

  return WorkflowMergeAuth.of({
    setProjectPolicy,
    getProjectPolicy,
    deleteProjectPolicy,
    verifyUnattendedMerge,
    executeAuthorizedMerge,
  });
};

export const layerWithSecret = (
  secret: Uint8Array,
): Layer.Layer<
  WorkflowMergeAuth,
  never,
  | WorkflowInitiatorStore.WorkflowInitiatorStore
  | WorkflowForge
  | StepServices.KeyValues
  | WorkflowMergeSessionVerifier
  | Mac.Mac
> =>
  Layer.effect(
    WorkflowMergeAuth,
    Effect.gen(function* () {
      const initiators = yield* WorkflowInitiatorStore.WorkflowInitiatorStore;
      const forge = yield* WorkflowForge;
      const keyValues = yield* StepServices.KeyValues;
      const sessionVerifier = yield* WorkflowMergeSessionVerifier;
      const policySigner = yield* PayloadSigner.fromSecret(secret);
      return makeWithSigner(initiators, forge, keyValues, sessionVerifier, policySigner);
    }),
  );
