import {
  AuthEnvironmentScopes,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  ServerAuthSessionMethod,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  IsoDateTime,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Mac from "effect/crypto/Mac";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import type * as SessionStore from "../auth/SessionStore.ts";
import * as StepServices from "./stepServices.ts";

/** Reserved server-internal store prefix; never reachable through `prd-discussion/` client RPCs. */
const WORKFLOW_INITIATOR_KEY_PREFIX = "t3-internal/workflow-initiators/";

export const WorkflowExecutionMode = Schema.Literals(["manual", "full_auto"]);
export type WorkflowExecutionMode = typeof WorkflowExecutionMode.Type;

export const WorkflowInitiatorPrincipalType = Schema.Literals(["session", "local-cli"]);
export type WorkflowInitiatorPrincipalType = typeof WorkflowInitiatorPrincipalType.Type;

export const WorkflowInitiatorIdentity = Schema.Struct({
  principalType: WorkflowInitiatorPrincipalType,
  sessionId: Schema.optional(AuthSessionId),
  subject: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  grantedScopes: AuthEnvironmentScopes,
  sessionMethod: Schema.optional(ServerAuthSessionMethod),
  proofKeyThumbprint: Schema.optional(TrimmedNonEmptyString),
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  peerLink: Schema.optional(Schema.Boolean),
});
export type WorkflowInitiatorIdentity = typeof WorkflowInitiatorIdentity.Type;

export const WorkflowInitiatorRecord = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  runId: TrimmedNonEmptyString,
  workflow: TrimmedNonEmptyString,
  projectId: ProjectId,
  mode: WorkflowExecutionMode,
  initiator: WorkflowInitiatorIdentity,
  recordedAt: IsoDateTime,
  expiresAt: Schema.optional(IsoDateTime),
  revokedAt: Schema.optional(IsoDateTime),
  revokedReason: Schema.optional(TrimmedNonEmptyString),
});
export type WorkflowInitiatorRecord = typeof WorkflowInitiatorRecord.Type;

const SignedInitiatorEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  recordJson: Schema.String,
  signature: TrimmedNonEmptyString,
});

const decodeEnvelopeJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(SignedInitiatorEnvelope),
);
const encodeEnvelopeJson = Schema.encodeSync(Schema.fromJsonString(SignedInitiatorEnvelope));
const decodeRecordJson = Schema.decodeUnknownResult(Schema.fromJsonString(WorkflowInitiatorRecord));
const encodeRecordJson = Schema.encodeSync(Schema.fromJsonString(WorkflowInitiatorRecord));

export interface RecordWorkflowInitiatorInput {
  readonly runId: string;
  readonly workflow: string;
  readonly projectId: ProjectId;
  readonly mode: WorkflowExecutionMode;
  readonly initiator: WorkflowInitiatorIdentity;
  readonly expiresAt?: DateTime.Utc | undefined;
}

export interface RecordWorkflowInitiatorFromSessionInput {
  readonly runId: string;
  readonly workflow: string;
  readonly projectId: ProjectId;
  readonly mode: WorkflowExecutionMode;
  readonly session: SessionStore.VerifiedSession;
  readonly expiresAt?: DateTime.Utc | undefined;
}

export class WorkflowInitiatorValidationError extends Schema.TaggedError<WorkflowInitiatorValidationError>()(
  "WorkflowInitiatorValidationError",
  {
    code: Schema.Literals([
      "invalid_run_id",
      "invalid_workflow",
      "invalid_project_id",
      "missing_session_id",
      "invalid_subject",
      "invalid_label",
      "peer_link_forbidden",
      "insufficient_scopes",
      "already_expired",
      "invalid_revocation_reason",
    ]),
    runId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WorkflowInitiatorAlreadyBoundError extends Schema.TaggedError<WorkflowInitiatorAlreadyBoundError>()(
  "WorkflowInitiatorAlreadyBoundError",
  {
    runId: Schema.String,
  },
) {
  override get message(): string {
    return `Workflow run ${this.runId} already has a bound initiator record.`;
  }
}

export class WorkflowInitiatorNotFoundError extends Schema.TaggedError<WorkflowInitiatorNotFoundError>()(
  "WorkflowInitiatorNotFoundError",
  {
    runId: Schema.String,
  },
) {
  override get message(): string {
    return `No initiator record exists for workflow run ${this.runId}.`;
  }
}

export class WorkflowInitiatorTamperedError extends Schema.TaggedError<WorkflowInitiatorTamperedError>()(
  "WorkflowInitiatorTamperedError",
  {
    runId: Schema.String,
    reason: Schema.Literals([
      "malformed_envelope",
      "invalid_signature",
      "malformed_record",
      "run_id_mismatch",
    ]),
  },
) {
  override get message(): string {
    return `Persisted initiator record for workflow run ${this.runId} failed integrity verification (${this.reason}).`;
  }
}

export class WorkflowInitiatorStoreError extends Schema.TaggedError<WorkflowInitiatorStoreError>()(
  "WorkflowInitiatorStoreError",
  {
    operation: Schema.Literals(["record", "get", "revoke"]),
    runId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workflow initiator store failed during ${this.operation} for run ${this.runId}.`;
  }
}

export const isWorkflowInitiatorValidationError = Schema.is(WorkflowInitiatorValidationError);
export const isWorkflowInitiatorAlreadyBoundError = Schema.is(WorkflowInitiatorAlreadyBoundError);

export const initiatorStorageKey = (runId: string) => `${WORKFLOW_INITIATOR_KEY_PREFIX}${runId}`;

export class WorkflowInitiatorStore extends Context.Service<
  WorkflowInitiatorStore,
  {
    readonly record: (
      input: RecordWorkflowInitiatorInput,
    ) => Effect.Effect<
      WorkflowInitiatorRecord,
      | WorkflowInitiatorValidationError
      | WorkflowInitiatorAlreadyBoundError
      | WorkflowInitiatorStoreError
    >;
    readonly recordFromVerifiedSession: (
      input: RecordWorkflowInitiatorFromSessionInput,
    ) => Effect.Effect<
      WorkflowInitiatorRecord,
      | WorkflowInitiatorValidationError
      | WorkflowInitiatorAlreadyBoundError
      | WorkflowInitiatorStoreError
    >;
    readonly get: (
      runId: string,
    ) => Effect.Effect<
      Option.Option<WorkflowInitiatorRecord>,
      WorkflowInitiatorTamperedError | WorkflowInitiatorStoreError
    >;
    readonly revoke: (input: {
      readonly runId: string;
      readonly reason: string;
    }) => Effect.Effect<
      WorkflowInitiatorRecord,
      | WorkflowInitiatorValidationError
      | WorkflowInitiatorNotFoundError
      | WorkflowInitiatorTamperedError
      | WorkflowInitiatorStoreError
    >;
  }
>()("t3/workflows/WorkflowInitiatorStore") {}

const makeWithSigner = <SignerError>(
  keyValues: StepServices.KeyValues["Service"],
  signer: PayloadSigner.PayloadSigner<SignerError>,
): WorkflowInitiatorStore["Service"] => {
  const verifyStoredEnvelope = Effect.fn("WorkflowInitiatorStore.verifyStoredEnvelope")(function* (
    runId: string,
    raw: string,
    operation: "get" | "revoke",
  ) {
    const parsedEnvelope = decodeEnvelopeJson(raw);
    if (Result.isFailure(parsedEnvelope)) {
      return yield* new WorkflowInitiatorTamperedError({
        runId,
        reason: "malformed_envelope",
      });
    }
    const validSignature = yield* signer
      .verify(parsedEnvelope.success.recordJson, parsedEnvelope.success.signature)
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorkflowInitiatorStoreError({
              operation,
              runId,
              cause,
            }),
        ),
      );
    if (!validSignature) {
      return yield* new WorkflowInitiatorTamperedError({
        runId,
        reason: "invalid_signature",
      });
    }
    const parsedRecord = decodeRecordJson(parsedEnvelope.success.recordJson);
    if (Result.isFailure(parsedRecord)) {
      return yield* new WorkflowInitiatorTamperedError({
        runId,
        reason: "malformed_record",
      });
    }
    if (parsedRecord.success.runId !== runId) {
      return yield* new WorkflowInitiatorTamperedError({
        runId,
        reason: "run_id_mismatch",
      });
    }
    return parsedRecord.success;
  });

  const signRecord = Effect.fn("WorkflowInitiatorStore.signRecord")(function* (
    record: WorkflowInitiatorRecord,
    operation: "record" | "revoke",
  ) {
    const recordJson = encodeRecordJson(record);
    const signature = yield* signer.sign(recordJson).pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowInitiatorStoreError({
            operation,
            runId: record.runId,
            cause,
          }),
      ),
    );
    return encodeEnvelopeJson({
      version: 1,
      recordJson,
      signature: TrimmedNonEmptyString.make(signature),
    });
  });

  const record = Effect.fn("WorkflowInitiatorStore.record")(function* (
    input: RecordWorkflowInitiatorInput,
  ) {
    const runId = input.runId.trim();
    if (runId.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_run_id",
        runId: input.runId,
        reason: "Workflow run id must be non-empty.",
      });
    }
    const workflow = input.workflow.trim();
    if (workflow.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_workflow",
        runId,
        reason: "Workflow name must be non-empty.",
      });
    }
    const projectId = input.projectId.trim();
    if (projectId.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_project_id",
        runId,
        reason: "Project id must be non-empty.",
      });
    }
    const subject = input.initiator.subject.trim();
    if (subject.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_subject",
        runId,
        reason: "Initiator subject must be non-empty.",
      });
    }
    const label = input.initiator.label.trim();
    if (label.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_label",
        runId,
        reason: "Initiator label must be non-empty.",
      });
    }
    if (input.initiator.principalType === "session" && input.initiator.sessionId === undefined) {
      return yield* new WorkflowInitiatorValidationError({
        code: "missing_session_id",
        runId,
        reason: "Session-backed workflow initiators must bind a server-verified sessionId.",
      });
    }
    if (input.mode === "full_auto") {
      if (input.initiator.peerLink === true) {
        return yield* new WorkflowInitiatorValidationError({
          code: "peer_link_forbidden",
          runId,
          reason: "Peer-linked sessions cannot authorize unattended full_auto workflow runs.",
        });
      }
      const scopes = new Set(input.initiator.grantedScopes);
      if (!scopes.has(AuthOrchestrationOperateScope) || !scopes.has(AuthSourceControlWriteScope)) {
        return yield* new WorkflowInitiatorValidationError({
          code: "insufficient_scopes",
          runId,
          reason:
            "Unattended full_auto workflow runs require both orchestration:operate and source-control:write scopes.",
        });
      }
    }
    const now = yield* DateTime.now;
    if (
      input.expiresAt !== undefined &&
      DateTime.toEpochMillis(input.expiresAt) <= DateTime.toEpochMillis(now)
    ) {
      return yield* new WorkflowInitiatorValidationError({
        code: "already_expired",
        runId,
        reason: "Initiator authorization expiry must be in the future.",
      });
    }

    const normalizedRecord: WorkflowInitiatorRecord = {
      schemaVersion: 1,
      runId: TrimmedNonEmptyString.make(runId),
      workflow: TrimmedNonEmptyString.make(workflow),
      projectId: ProjectId.make(projectId),
      mode: input.mode,
      initiator: {
        principalType: input.initiator.principalType,
        ...(input.initiator.sessionId === undefined
          ? {}
          : { sessionId: input.initiator.sessionId }),
        subject: TrimmedNonEmptyString.make(subject),
        label: TrimmedNonEmptyString.make(label),
        grantedScopes: [...new Set(input.initiator.grantedScopes)],
        ...(input.initiator.sessionMethod === undefined
          ? {}
          : { sessionMethod: input.initiator.sessionMethod }),
        ...(input.initiator.proofKeyThumbprint === undefined
          ? {}
          : { proofKeyThumbprint: input.initiator.proofKeyThumbprint }),
        ...(input.initiator.runtimeModeCeiling === undefined
          ? {}
          : { runtimeModeCeiling: input.initiator.runtimeModeCeiling }),
        ...(input.initiator.peerLink === undefined ? {} : { peerLink: input.initiator.peerLink }),
      },
      recordedAt: IsoDateTime.make(DateTime.formatIso(now)),
      ...(input.expiresAt === undefined
        ? {}
        : { expiresAt: IsoDateTime.make(DateTime.formatIso(input.expiresAt)) }),
    };

    const envelopeJson = yield* signRecord(normalizedRecord, "record");
    const storageKey = initiatorStorageKey(runId);

    // Write-once bind inside a single transaction so a second start cannot hijack an active run.
    yield* keyValues.transaction(
      Effect.gen(function* () {
        const existing = yield* keyValues.get(storageKey);
        if (existing !== undefined) {
          return yield* new WorkflowInitiatorAlreadyBoundError({ runId });
        }
        yield* keyValues.set(storageKey, envelopeJson);
      }),
    );

    return normalizedRecord;
  });

  const recordFromVerifiedSession = Effect.fn("WorkflowInitiatorStore.recordFromVerifiedSession")(
    function* (input: RecordWorkflowInitiatorFromSessionInput) {
      const sessionExpiry =
        input.session.expiresAt === undefined ? undefined : DateTime.toUtc(input.session.expiresAt);
      const effectiveExpiresAt =
        input.expiresAt !== undefined && sessionExpiry !== undefined
          ? DateTime.toEpochMillis(input.expiresAt) < DateTime.toEpochMillis(sessionExpiry)
            ? input.expiresAt
            : sessionExpiry
          : (input.expiresAt ?? sessionExpiry);
      return yield* record({
        runId: input.runId,
        workflow: input.workflow,
        projectId: input.projectId,
        mode: input.mode,
        expiresAt: effectiveExpiresAt,
        initiator: {
          principalType: "session",
          sessionId: input.session.sessionId,
          subject: TrimmedNonEmptyString.make(input.session.subject),
          label: TrimmedNonEmptyString.make(
            EnvironmentAuth.clientSessionLabel(input.session.client),
          ),
          grantedScopes: [...input.session.scopes],
          sessionMethod: input.session.method,
          ...(input.session.proofKeyThumbprint === undefined
            ? {}
            : {
                proofKeyThumbprint: TrimmedNonEmptyString.make(input.session.proofKeyThumbprint),
              }),
          ...(input.session.runtimeModeCeiling === undefined
            ? {}
            : { runtimeModeCeiling: input.session.runtimeModeCeiling }),
          ...(input.session.peerLink === true ? { peerLink: true } : {}),
        },
      });
    },
  );

  const get = Effect.fn("WorkflowInitiatorStore.get")(function* (runId: string) {
    const normalizedRunId = runId.trim();
    if (normalizedRunId.length === 0) return Option.none<WorkflowInitiatorRecord>();
    const raw = yield* keyValues.get(initiatorStorageKey(normalizedRunId));
    if (raw === undefined) return Option.none<WorkflowInitiatorRecord>();
    return Option.some(yield* verifyStoredEnvelope(normalizedRunId, raw, "get"));
  });

  const revoke = Effect.fn("WorkflowInitiatorStore.revoke")(function* (input: {
    readonly runId: string;
    readonly reason: string;
  }) {
    const runId = input.runId.trim();
    const reason = input.reason.trim();
    if (runId.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_run_id",
        runId: input.runId,
        reason: "Workflow run id must be non-empty.",
      });
    }
    if (reason.length === 0) {
      return yield* new WorkflowInitiatorValidationError({
        code: "invalid_revocation_reason",
        runId,
        reason: "Revocation reason must be non-empty.",
      });
    }
    const now = yield* DateTime.now;
    const storageKey = initiatorStorageKey(runId);

    return yield* keyValues.transaction(
      Effect.gen(function* () {
        const raw = yield* keyValues.get(storageKey);
        if (raw === undefined) {
          return yield* new WorkflowInitiatorNotFoundError({ runId });
        }
        const existing = yield* verifyStoredEnvelope(runId, raw, "revoke");
        const revoked: WorkflowInitiatorRecord = {
          ...existing,
          revokedAt: existing.revokedAt ?? IsoDateTime.make(DateTime.formatIso(now)),
          revokedReason: TrimmedNonEmptyString.make(reason),
        };
        const envelopeJson = yield* signRecord(revoked, "revoke");
        yield* keyValues.set(storageKey, envelopeJson);
        return revoked;
      }),
    );
  });

  return WorkflowInitiatorStore.of({
    record,
    recordFromVerifiedSession,
    get,
    revoke,
  });
};

export const layerWithSecret = (
  secret: Uint8Array,
): Layer.Layer<WorkflowInitiatorStore, never, StepServices.KeyValues | Mac.Mac> =>
  Layer.effect(
    WorkflowInitiatorStore,
    Effect.gen(function* () {
      const keyValues = yield* StepServices.KeyValues;
      const signer = yield* PayloadSigner.fromSecret(secret);
      return makeWithSigner(keyValues, signer);
    }),
  );
