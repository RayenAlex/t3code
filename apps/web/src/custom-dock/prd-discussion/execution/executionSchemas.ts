import type { WorkflowQuestion, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  decodeReassembledStage,
  reassembleViewStagesFromSteps,
  type ViewStageReassemblyError,
} from "../schemas";

const DesignArtifactSchema = Schema.Struct({
  designThreadId: Schema.optional(Schema.String),
  designEnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  htmlRenderItemIds: Schema.Array(Schema.String),
  prototypeTopic: Schema.optional(Schema.String),
  screens: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      summary: Schema.String,
    }),
  ),
  copy: Schema.Array(
    Schema.Struct({
      location: Schema.String,
      text: Schema.String,
    }),
  ),
  interactions: Schema.Array(
    Schema.Struct({
      trigger: Schema.String,
      behavior: Schema.String,
    }),
  ),
  takeoverNote: Schema.optional(Schema.String),
});
type DesignArtifact = typeof DesignArtifactSchema.Type;

const DesignReviewSchema = Schema.Struct({
  approved: Schema.Boolean,
  summary: Schema.String,
  findings: Schema.Array(
    Schema.Struct({
      severity: Schema.Literals(["P0", "P1", "P2"]),
      area: Schema.String,
      issue: Schema.String,
      suggestion: Schema.String,
    }),
  ),
  copyFeedback: Schema.Array(Schema.String),
});
type DesignReview = typeof DesignReviewSchema.Type;

const DesignViewPayloadSchema = Schema.Struct({
  skipped: Schema.Boolean,
  artifact: Schema.NullOr(DesignArtifactSchema),
  review: Schema.optional(Schema.NullOr(DesignReviewSchema)),
  revised: Schema.optional(Schema.Boolean),
  designThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  designEnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  htmlRenderItemIds: Schema.optional(Schema.Array(Schema.String)),
  prototypeTopic: Schema.optional(Schema.NullOr(Schema.String)),
});

const DesignRevisedViewPayloadSchema = Schema.Struct({
  revision: Schema.Number,
  artifact: DesignArtifactSchema,
  designThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  designEnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  htmlRenderItemIds: Schema.optional(Schema.Array(Schema.String)),
});

const SmokeAssertionSchema = Schema.Struct({
  id: Schema.String,
  target: Schema.String,
  expected: Schema.String,
  commandOrEndpoint: Schema.optional(Schema.String),
});

const PlannedTaskSchema = Schema.Struct({
  taskId: Schema.String,
  title: Schema.String,
  ownerRole: Schema.String,
  description: Schema.String,
  targetFiles: Schema.Array(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  acceptanceIds: Schema.Array(Schema.String),
});

const ACCEPTANCE_THEN_KEY = "then" as const;

const ContractAndAcceptanceSchema = Schema.Struct({
  apis: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      method: Schema.optional(Schema.String),
      pathOrRpc: Schema.String,
      requestSummary: Schema.String,
      responseSummary: Schema.String,
    }),
  ),
  dataModels: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      fields: Schema.Array(Schema.String),
      invariants: Schema.Array(Schema.String),
    }),
  ),
  acceptance: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      given: Schema.String,
      when: Schema.String,
      [ACCEPTANCE_THEN_KEY]: Schema.String,
    }),
  ),
  smokeAssertions: Schema.Array(SmokeAssertionSchema),
  tasks: Schema.Array(PlannedTaskSchema),
});

const ContractViewPayloadSchema = Schema.Struct({
  contract: ContractAndAcceptanceSchema,
  orderedTaskIds: Schema.Array(Schema.String),
  smokeAssertionCount: Schema.Number,
  hasMinimumSmokeAssertions: Schema.optional(Schema.Boolean),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ContractViewPayload = typeof ContractViewPayloadSchema.Type;

const DispatchVerificationSchema = Schema.Struct({
  valid: Schema.Boolean,
  shaFormatValid: Schema.optional(Schema.Boolean),
  allTestsPassed: Schema.optional(Schema.Boolean),
  errors: Schema.Array(Schema.String),
});

const DispatchReceiptSchema = Schema.Struct({
  taskId: Schema.String,
  seat: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
  headSha: Schema.String,
  files: Schema.Array(Schema.String),
  testsRun: Schema.Array(
    Schema.Struct({
      cmd: Schema.String,
      passed: Schema.Boolean,
      summary: Schema.optional(Schema.String),
    }),
  ),
  notes: Schema.String,
  threadId: Schema.optional(Schema.String),
  verification: Schema.optional(DispatchVerificationSchema),
});
export type DispatchReceipt = typeof DispatchReceiptSchema.Type;

const DispatchViewPayloadSchema = Schema.Struct({
  round: Schema.optional(Schema.Number),
  fixRound: Schema.optional(Schema.Number),
  baseRef: Schema.optional(Schema.String),
  targetedTaskIds: Schema.optional(Schema.Array(Schema.String)),
  receipts: Schema.Array(DispatchReceiptSchema),
});

const MergedTaskRecordSchema = Schema.Struct({
  taskId: Schema.String,
  branch: Schema.String,
  verifiedSha: Schema.String,
  appliedStrategy: Schema.Literals(["merge", "cherry-pick", "already_applied"]),
  appliedCommitSha: Schema.optional(Schema.String),
});

const AppliedCommitEntrySchema = Schema.Struct({
  taskId: Schema.String,
  sourceSha: Schema.String,
  appliedCommitSha: Schema.String,
  round: Schema.Number,
});

const ConflictResolutionSchema = Schema.Struct({
  taskId: Schema.String,
  files: Schema.Array(Schema.String),
  resolution: Schema.String,
  resolvedBy: Schema.Literals(["integrator", "human"]),
});

const IntegrationReceiptSchema = Schema.Struct({
  round: Schema.Number,
  integratorSeatId: Schema.String,
  integratorThreadId: Schema.optional(Schema.String),
  baseRef: Schema.String,
  baseSha: Schema.String,
  integrationBranch: Schema.String,
  integrationWorktreePath: Schema.String,
  status: Schema.Literals(["integrated", "conflict_needs_human"]),
  mergedTasks: Schema.Array(MergedTaskRecordSchema),
  appliedCommits: Schema.Array(AppliedCommitEntrySchema),
  integrationHeadSha: Schema.String,
  conflictResolutions: Schema.Array(ConflictResolutionSchema),
  cleanupPolicy: Schema.Struct({
    cleanupTaskWorktreesOnSuccess: Schema.Boolean,
    cleanedWorktreePaths: Schema.Array(Schema.String),
    preservedIntegrationWorktree: Schema.Boolean,
    cleanupDeferredReason: Schema.optional(Schema.String),
  }),
});

const IntegrationViewPayloadSchema = Schema.Struct({
  receipt: IntegrationReceiptSchema,
  skippedAlreadyAppliedCount: Schema.Number,
});
export type IntegrationViewPayload = typeof IntegrationViewPayloadSchema.Type;

const IntegrationTestFailureSchema = Schema.Struct({
  taskId: Schema.optional(Schema.String),
  ownerSeatId: Schema.optional(Schema.String),
  summary: Schema.String,
  reproCmd: Schema.optional(Schema.String),
});

const IntegrationTestReceiptSchema = Schema.Struct({
  round: Schema.Number,
  integrationWorktreePath: Schema.String,
  baseIntegrationHeadSha: Schema.String,
  latestHeadSha: Schema.String,
  committedChanges: Schema.Boolean,
  commitMessage: Schema.optional(Schema.String),
  testsRun: Schema.Array(
    Schema.Struct({
      cmd: Schema.String,
      passed: Schema.Boolean,
      outputSummary: Schema.optional(Schema.String),
    }),
  ),
  acceptanceChecks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      passed: Schema.Boolean,
      note: Schema.optional(Schema.String),
    }),
  ),
  smokePreviewChecks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      passed: Schema.Boolean,
      note: Schema.optional(Schema.String),
    }),
  ),
  allPassed: Schema.Boolean,
  failures: Schema.Array(IntegrationTestFailureSchema),
  threadId: Schema.optional(Schema.String),
});

const IntegrationTestViewPayloadSchema = Schema.Struct({
  receipt: IntegrationTestReceiptSchema,
  shaAdvanced: Schema.Boolean,
  lockedHeadSha: Schema.String,
});
export type IntegrationTestViewPayload = typeof IntegrationTestViewPayloadSchema.Type;

const PrReviewRemarkSchema = Schema.Struct({
  round: Schema.Number,
  approved: Schema.Boolean,
  reviewedHeadSha: Schema.String,
  summary: Schema.String,
  comments: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      line: Schema.optional(Schema.Number),
      severity: Schema.Literals(["P0", "P1", "P2"]),
      comment: Schema.String,
      suggestion: Schema.String,
    }),
  ),
});

const PrFixOutputSchema = Schema.Struct({
  newHeadSha: Schema.String,
  fixesSummary: Schema.String,
  pushed: Schema.Boolean,
});

const PrReviewViewPayloadSchema = Schema.Struct({
  round: Schema.Number,
  prUrl: Schema.String,
  review: PrReviewRemarkSchema,
  fix: Schema.NullOr(PrFixOutputSchema),
  retest: Schema.NullOr(IntegrationTestReceiptSchema),
  lockedReviewedHeadSha: Schema.String,
});
export type PrReviewViewPayload = typeof PrReviewViewPayloadSchema.Type;

const AtomicMergeMethodSchema = Schema.Literals(["merge", "squash", "rebase"]);
export type AtomicMergeMethod = typeof AtomicMergeMethodSchema.Type;

const PrStatusViewPayloadSchema = Schema.Struct({
  ok: Schema.Boolean,
  prUrl: Schema.String,
  state: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  reviewedHeadSha: Schema.String,
  mergeability: Schema.String,
  inAppAtomicMergeAllowed: Schema.Boolean,
  atomicMergeMethods: Schema.Array(AtomicMergeMethodSchema),
  atomicMergeReason: Schema.String,
  reasons: Schema.Array(Schema.String),
});
export type PrStatusViewPayload = typeof PrStatusViewPayloadSchema.Type;

const ReleaseLaunchStateSchema = Schema.Literals([
  "not_launched",
  "unknown",
  "launched_mismatch",
  "launched_unverified",
  "launched_verified",
]);
export type ReleaseLaunchState = typeof ReleaseLaunchStateSchema.Type;

const ReleaseReportSchema = Schema.Struct({
  prUrl: Schema.String,
  reviewedHeadSha: Schema.String,
  mergeCommitSha: Schema.NullOr(Schema.String),
  mergeStrategy: Schema.Literals(["ff", "merge", "squash", "rebase", "unknown"]),
  contentProofVerified: Schema.Boolean,
  checksReverifiedAtMerge: Schema.Boolean,
  checksReverifiedAtRelease: Schema.Boolean,
  launchState: ReleaseLaunchStateSchema,
  reason: Schema.String,
  releaseIdempotencyKey: Schema.NullOr(Schema.String),
  deployedCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  artifactDigest: Schema.optional(Schema.NullOr(Schema.String)),
  mergeActor: Schema.NullOr(Schema.String),
  deployHookOutput: Schema.String,
  smokeResults: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      passed: Schema.Boolean,
      detail: Schema.optional(Schema.String),
    }),
  ),
});
export type ReleaseReport = typeof ReleaseReportSchema.Type;

const MergeConfirmQuestionDataSchema = Schema.Struct({
  prUrl: Schema.String,
  reviewedHeadSha: Schema.String,
  inAppAtomicMergeAllowed: Schema.Boolean,
  atomicMergeMethods: Schema.Array(AtomicMergeMethodSchema),
  atomicMergeReason: Schema.String,
  smokeAssertions: Schema.Array(SmokeAssertionSchema),
  answerDoesNotAuthorizeMerge: Schema.optional(Schema.Boolean),
});

const MergeWaitTimeoutQuestionDataSchema = Schema.Struct({
  prUrl: Schema.String,
  reviewedHeadSha: Schema.String,
  waitAttempt: Schema.Number,
});

const RecoverQuestionDataSchema = Schema.Struct({
  recoverSeq: Schema.Number,
  baseStepName: Schema.String,
  failedStep: Schema.String,
  stage: Schema.String,
  attempt: Schema.Number,
  seatId: Schema.NullOr(Schema.String),
  failureReason: Schema.String,
  failedThreadId: Schema.NullOr(Schema.String),
  failedEnvironment: Schema.NullOr(Schema.String),
  currentModel: Schema.Unknown,
  canSkip: Schema.Boolean,
  canRollback: Schema.Boolean,
  previousParseError: Schema.optional(Schema.String),
});
export type RecoverQuestionData = typeof RecoverQuestionDataSchema.Type;

const DesignGateQuestionDataSchema = Schema.Struct({
  revision: Schema.Number,
  designThreadId: Schema.NullOr(Schema.String),
  designEnvironmentId: Schema.NullOr(Schema.String),
  htmlRenderItemIds: Schema.Array(Schema.String),
  prototypeTopic: Schema.NullOr(Schema.String),
  screenCount: Schema.Number,
});

const IntegrateConflictQuestionDataSchema = Schema.Struct({
  round: Schema.Number,
  integrationBranch: Schema.String,
  integrationWorktreePath: Schema.String,
  integratorThreadId: Schema.String,
  conflictResolutions: Schema.Array(ConflictResolutionSchema),
  appliedCommits: Schema.Array(AppliedCommitEntrySchema),
});

const TestExhaustedQuestionDataSchema = Schema.Struct({
  fixRoundsRun: Schema.Number,
  maxFixRounds: Schema.Number,
  latestHeadSha: Schema.NullOr(Schema.String),
  failures: Schema.Array(IntegrationTestFailureSchema),
});

const RunResultExecutionFallbackSchema = Schema.Struct({
  execution: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        releaseReport: Schema.NullOr(ReleaseReportSchema),
      }),
    ),
  ),
});

const decodeDesignView = Schema.decodeUnknownOption(DesignViewPayloadSchema);
const decodeDesignRevisedView = Schema.decodeUnknownOption(DesignRevisedViewPayloadSchema);
const decodeContractView = Schema.decodeUnknownOption(ContractViewPayloadSchema);
const decodeDispatchView = Schema.decodeUnknownOption(DispatchViewPayloadSchema);
const decodeIntegrationView = Schema.decodeUnknownOption(IntegrationViewPayloadSchema);
const decodeIntegrationTestView = Schema.decodeUnknownOption(IntegrationTestViewPayloadSchema);
const decodePrReviewView = Schema.decodeUnknownOption(PrReviewViewPayloadSchema);
const decodePrStatusView = Schema.decodeUnknownOption(PrStatusViewPayloadSchema);
const decodeReleaseReport = Schema.decodeUnknownOption(ReleaseReportSchema);
const decodeMergeConfirmData = Schema.decodeUnknownOption(MergeConfirmQuestionDataSchema);
const decodeMergeWaitTimeoutData = Schema.decodeUnknownOption(MergeWaitTimeoutQuestionDataSchema);
const decodeRecoverData = Schema.decodeUnknownOption(RecoverQuestionDataSchema);
const decodeDesignGateData = Schema.decodeUnknownOption(DesignGateQuestionDataSchema);
const decodeIntegrateConflictData = Schema.decodeUnknownOption(IntegrateConflictQuestionDataSchema);
const decodeTestExhaustedData = Schema.decodeUnknownOption(TestExhaustedQuestionDataSchema);
const decodeRunResultExecution = Schema.decodeUnknownOption(RunResultExecutionFallbackSchema);

export interface ResolvedDesignState {
  readonly skipped: boolean;
  readonly artifact: DesignArtifact | null;
  readonly review: DesignReview | null;
  readonly revised: boolean;
  readonly revisionCount: number;
  readonly designThreadId: string | null;
  readonly designEnvironmentId: string | null;
  readonly htmlRenderItemIds: ReadonlyArray<string>;
  readonly prototypeTopic: string | null;
}

export interface DispatchRoundEntry {
  readonly round: number;
  readonly isFix: boolean;
  readonly targetedTaskIds: ReadonlyArray<string>;
  readonly receipts: ReadonlyArray<DispatchReceipt>;
}

export type ActiveExecutionGate =
  | {
      readonly kind: "merge-confirm";
      readonly question: WorkflowQuestion;
      readonly data: typeof MergeConfirmQuestionDataSchema.Type | null;
    }
  | {
      readonly kind: "merge-wait-timeout";
      readonly question: WorkflowQuestion;
      readonly data: typeof MergeWaitTimeoutQuestionDataSchema.Type | null;
    }
  | {
      readonly kind: "pr-checks-blocked";
      readonly question: WorkflowQuestion;
      readonly data: PrStatusViewPayload | null;
    }
  | {
      readonly kind: "release-verify";
      readonly question: WorkflowQuestion;
      readonly data: ReleaseReport | null;
    }
  | {
      readonly kind: "release-reconcile";
      readonly question: WorkflowQuestion;
      readonly data: ReleaseReport | null;
    }
  | {
      readonly kind: "recover";
      readonly question: WorkflowQuestion;
      readonly data: RecoverQuestionData | null;
    }
  | {
      readonly kind: "design-gate";
      readonly question: WorkflowQuestion;
      readonly data: typeof DesignGateQuestionDataSchema.Type | null;
    }
  | {
      readonly kind: "integrate-conflict";
      readonly question: WorkflowQuestion;
      readonly data: typeof IntegrateConflictQuestionDataSchema.Type | null;
    }
  | {
      readonly kind: "test-exhausted";
      readonly question: WorkflowQuestion;
      readonly data: typeof TestExhaustedQuestionDataSchema.Type | null;
    };

export interface ExecutionBoardState {
  readonly design: ResolvedDesignState | null;
  readonly contract: ContractViewPayload | null;
  readonly dispatchRounds: ReadonlyArray<DispatchRoundEntry>;
  readonly latestReceiptsByTask: ReadonlyArray<DispatchReceipt>;
  readonly integrationRounds: ReadonlyArray<IntegrationViewPayload>;
  readonly latestIntegration: IntegrationViewPayload | null;
  readonly testRounds: ReadonlyArray<IntegrationTestViewPayload>;
  readonly latestTest: IntegrationTestViewPayload | null;
  readonly prReviewRounds: ReadonlyArray<PrReviewViewPayload>;
  readonly prStatus: PrStatusViewPayload | null;
  readonly releaseReport: ReleaseReport | null;
  readonly waitingForMerge: boolean;
  readonly activeGate: ActiveExecutionGate | null;
  readonly stageErrors: ReadonlyArray<ViewStageReassemblyError>;
}

const DESIGN_REVISED_STAGE_RE = /^design-revised\/(\d+)$/;
const DISPATCH_FIX_STAGE_RE = /^dispatch\/fix\/(\d+)$/;
const INTEGRATE_STAGE_RE = /^integrate\/(\d+)$/;
const TEST_STAGE_RE = /^test\/(\d+)$/;
const PR_REVIEW_STAGE_RE = /^pr-review\/(\d+)$/;
const WAIT_MERGED_STEP_RE = /^pr\/wait-merged\/\d+$/;

function isExecutionStageName(stage: string): boolean {
  return (
    stage === "design" ||
    DESIGN_REVISED_STAGE_RE.test(stage) ||
    stage === "contract" ||
    stage === "dispatch/0" ||
    DISPATCH_FIX_STAGE_RE.test(stage) ||
    INTEGRATE_STAGE_RE.test(stage) ||
    TEST_STAGE_RE.test(stage) ||
    PR_REVIEW_STAGE_RE.test(stage) ||
    stage === "pr-status" ||
    stage === "release"
  );
}

function readQuestionData(question: WorkflowQuestion): unknown {
  if (typeof question.request !== "object" || question.request === null) return undefined;
  return (question.request as { readonly data?: unknown }).data;
}

function classifyExecutionQuestion(question: WorkflowQuestion): ActiveExecutionGate | null {
  const data = readQuestionData(question);
  if (question.name.startsWith("merge-confirm/")) {
    return {
      kind: "merge-confirm",
      question,
      data: Option.getOrNull(decodeMergeConfirmData(data)),
    };
  }
  if (question.name.startsWith("merge-wait-timeout/")) {
    return {
      kind: "merge-wait-timeout",
      question,
      data: Option.getOrNull(decodeMergeWaitTimeoutData(data)),
    };
  }
  if (question.name.startsWith("pr-checks-blocked/")) {
    return {
      kind: "pr-checks-blocked",
      question,
      data: Option.getOrNull(decodePrStatusView(data)),
    };
  }
  if (question.name.startsWith("release-verify/")) {
    return {
      kind: "release-verify",
      question,
      data: Option.getOrNull(decodeReleaseReport(data)),
    };
  }
  if (question.name.startsWith("release-reconcile/")) {
    return {
      kind: "release-reconcile",
      question,
      data: Option.getOrNull(decodeReleaseReport(data)),
    };
  }
  if (question.name.startsWith("recover/")) {
    return {
      kind: "recover",
      question,
      data: Option.getOrNull(decodeRecoverData(data)),
    };
  }
  if (question.name.startsWith("design-gate/")) {
    return {
      kind: "design-gate",
      question,
      data: Option.getOrNull(decodeDesignGateData(data)),
    };
  }
  if (/^integrate\/\d+\/conflict$/.test(question.name)) {
    return {
      kind: "integrate-conflict",
      question,
      data: Option.getOrNull(decodeIntegrateConflictData(data)),
    };
  }
  if (question.name.startsWith("test/exhausted/")) {
    return {
      kind: "test-exhausted",
      question,
      data: Option.getOrNull(decodeTestExhaustedData(data)),
    };
  }
  return null;
}

function selectActiveExecutionGate(
  openQuestions: ReadonlyArray<WorkflowQuestion>,
  detailQuestions: ReadonlyArray<WorkflowQuestion>,
  runId: string,
): ActiveExecutionGate | null {
  const seen = new Set<string>();
  const combined: Array<WorkflowQuestion> = [];
  for (const question of [...openQuestions, ...detailQuestions]) {
    if (question.runId !== runId) continue;
    const key = `${question.runId}:${question.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(question);
  }
  for (const question of combined) {
    const classified = classifyExecutionQuestion(question);
    if (classified !== null) return classified;
  }
  return null;
}

function resolveDesignState(
  stages: Readonly<
    Record<string, ReturnType<typeof reassembleViewStagesFromSteps>["stages"][string]>
  >,
): ResolvedDesignState | null {
  const base = decodeReassembledStage(stages.design, decodeDesignView);
  const revisions: Array<{
    readonly revision: number;
    readonly payload: typeof DesignRevisedViewPayloadSchema.Type;
  }> = [];

  for (const [stageName, stageEntry] of Object.entries(stages)) {
    const match = DESIGN_REVISED_STAGE_RE.exec(stageName);
    if (match === null) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeDesignRevisedView);
    if (decoded !== null) {
      revisions.push({ revision: Number(match[1]), payload: decoded });
    }
  }
  revisions.sort((a, b) => a.revision - b.revision);

  if (base === null && revisions.length === 0) return null;

  const latestRevision = revisions.at(-1)?.payload ?? null;
  const activeArtifact = latestRevision?.artifact ?? base?.artifact ?? null;
  const designThreadId =
    latestRevision?.designThreadId ??
    latestRevision?.artifact.designThreadId ??
    base?.designThreadId ??
    base?.artifact?.designThreadId ??
    null;
  const designEnvironmentId =
    latestRevision?.designEnvironmentId ??
    latestRevision?.artifact.designEnvironmentId ??
    base?.designEnvironmentId ??
    base?.artifact?.designEnvironmentId ??
    null;
  const htmlRenderItemIds = [
    ...new Set([
      ...(base?.htmlRenderItemIds ?? base?.artifact?.htmlRenderItemIds ?? []),
      ...revisions.flatMap(
        (rev) => rev.payload.htmlRenderItemIds ?? rev.payload.artifact.htmlRenderItemIds,
      ),
    ]),
  ];
  const prototypeTopic =
    latestRevision?.artifact.prototypeTopic ??
    base?.prototypeTopic ??
    base?.artifact?.prototypeTopic ??
    null;

  return {
    skipped: latestRevision === null && (base?.skipped ?? activeArtifact === null),
    artifact: activeArtifact,
    review: base?.review ?? null,
    revised: revisions.length > 0 || Boolean(base?.revised),
    revisionCount: revisions.length,
    designThreadId: designThreadId && designThreadId.trim() !== "" ? designThreadId : null,
    designEnvironmentId:
      designEnvironmentId && designEnvironmentId.trim() !== "" ? designEnvironmentId : null,
    htmlRenderItemIds,
    prototypeTopic: prototypeTopic && prototypeTopic.trim() !== "" ? prototypeTopic : null,
  };
}

export function parseExecutionBoardState(
  detail: WorkflowRunDetail | null,
  openQuestions: ReadonlyArray<WorkflowQuestion>,
  runId: string,
): ExecutionBoardState {
  const steps = detail?.steps ?? [];
  const reassembled = reassembleViewStagesFromSteps(steps);
  const design = resolveDesignState(reassembled.stages);
  const contract = decodeReassembledStage(reassembled.stages.contract, decodeContractView);

  const dispatchRounds: Array<DispatchRoundEntry> = [];
  const initialDispatch = decodeReassembledStage(
    reassembled.stages["dispatch/0"],
    decodeDispatchView,
  );
  if (initialDispatch !== null) {
    dispatchRounds.push({
      round: 0,
      isFix: false,
      targetedTaskIds: initialDispatch.targetedTaskIds ?? [],
      receipts: initialDispatch.receipts,
    });
  }
  const fixDispatchRounds: Array<DispatchRoundEntry> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    const match = DISPATCH_FIX_STAGE_RE.exec(stageName);
    if (match === null) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeDispatchView);
    if (decoded !== null) {
      fixDispatchRounds.push({
        round: decoded.fixRound ?? Number(match[1]),
        isFix: true,
        targetedTaskIds: decoded.targetedTaskIds ?? [],
        receipts: decoded.receipts,
      });
    }
  }
  fixDispatchRounds.sort((a, b) => a.round - b.round);
  dispatchRounds.push(...fixDispatchRounds);

  const receiptByTask = new Map<string, DispatchReceipt>();
  for (const roundEntry of dispatchRounds) {
    for (const receipt of roundEntry.receipts) {
      receiptByTask.set(receipt.taskId, receipt);
    }
  }
  const latestReceiptsByTask: Array<DispatchReceipt> = [];
  const seenTaskIds = new Set<string>();
  for (const taskId of contract?.orderedTaskIds ?? []) {
    const receipt = receiptByTask.get(taskId);
    if (receipt !== undefined) {
      latestReceiptsByTask.push(receipt);
      seenTaskIds.add(taskId);
    }
  }
  for (const [taskId, receipt] of receiptByTask) {
    if (!seenTaskIds.has(taskId)) {
      latestReceiptsByTask.push(receipt);
    }
  }

  const integrationRounds: Array<IntegrationViewPayload> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    if (!INTEGRATE_STAGE_RE.test(stageName)) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeIntegrationView);
    if (decoded !== null) integrationRounds.push(decoded);
  }
  integrationRounds.sort((a, b) => a.receipt.round - b.receipt.round);

  const testRounds: Array<IntegrationTestViewPayload> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    if (!TEST_STAGE_RE.test(stageName)) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeIntegrationTestView);
    if (decoded !== null) testRounds.push(decoded);
  }
  testRounds.sort((a, b) => a.receipt.round - b.receipt.round);

  const prReviewRounds: Array<PrReviewViewPayload> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    if (!PR_REVIEW_STAGE_RE.test(stageName)) continue;
    const decoded = decodeReassembledStage(stageEntry, decodePrReviewView);
    if (decoded !== null) prReviewRounds.push(decoded);
  }
  prReviewRounds.sort((a, b) => a.round - b.round);

  const prStatus = decodeReassembledStage(reassembled.stages["pr-status"], decodePrStatusView);
  const releaseFromStage = decodeReassembledStage(reassembled.stages.release, decodeReleaseReport);
  const releaseFromResult = Option.getOrNull(decodeRunResultExecution(detail?.run.result))
    ?.execution?.releaseReport;
  const releaseReport = releaseFromStage ?? releaseFromResult ?? null;

  const activeGate = selectActiveExecutionGate(openQuestions, detail?.questions ?? [], runId);
  const waitingForMerge =
    steps.some((step) => WAIT_MERGED_STEP_RE.test(step.name) && step.status === "running") ||
    activeGate?.kind === "merge-wait-timeout";

  const stageErrors = Object.values(reassembled.errors).filter((err) =>
    isExecutionStageName(err.stage),
  );

  return {
    design,
    contract,
    dispatchRounds,
    latestReceiptsByTask,
    integrationRounds,
    latestIntegration: integrationRounds.at(-1) ?? null,
    testRounds,
    latestTest: testRounds.at(-1) ?? null,
    prReviewRounds,
    prStatus,
    releaseReport,
    waitingForMerge,
    activeGate,
    stageErrors,
  };
}
