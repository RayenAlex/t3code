import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ModelSpec } from "../schemas";

export const CHIEF_STEWARD_WORKFLOW_NAME = "chief-steward";
export const CHIEF_STEWARD_LATEST_VERSION = 3;
export const CHIEF_STEWARD_TEAM_CONFIG_KEY = "chief-steward/team-config/default";

export const StewardViewStage = Schema.Literals([
  "plan",
  "align",
  "prototype",
  "design",
  "build",
  "report",
]);
export type StewardViewStage = typeof StewardViewStage.Type;

export type StewardJourneyStage = "align" | "prototype" | "design" | "build" | "report";
export type StewardRunPhase = StewardJourneyStage | "done" | "cancelled";

export const StewardPrototypePolicy = Schema.Literals(["auto", "required", "skip"]);
export type StewardPrototypePolicy = typeof StewardPrototypePolicy.Type;

export const StewardTier = Schema.Literals(["small", "medium", "large"]);
export type StewardTier = typeof StewardTier.Type;

export const StewardRequestedTier = Schema.Literals(["auto", "small", "medium", "large"]);
export type StewardRequestedTier = typeof StewardRequestedTier.Type;

export const StewardPromptProfile = Schema.Literals([
  "auto",
  "frontier",
  "domestic-exploratory",
  "domestic-checklist",
  "off",
]);
export type StewardPromptProfile = typeof StewardPromptProfile.Type;

export const StewardPromptInjectScope = Schema.Literals(["build_audit", "all"]);
export type StewardPromptInjectScope = typeof StewardPromptInjectScope.Type;

export const StewardAuditVerdict = Schema.Literals([
  "approved",
  "blocked",
  "insufficient_evidence",
]);
export type StewardAuditVerdict = typeof StewardAuditVerdict.Type;

export const StewardAuditMode = Schema.Literals(["heterogeneous", "self_degraded"]);
export type StewardAuditMode = typeof StewardAuditMode.Type;

export const StewardScopeSignals = Schema.Struct({
  estimatedFiles: Schema.Number,
  crossModule: Schema.Boolean,
  touchesAuthOrSecurity: Schema.Boolean,
  touchesConcurrencyOrStateMachine: Schema.Boolean,
  touchesBillingOrMigration: Schema.Boolean,
  touchesPublicContract: Schema.Boolean,
  summary: Schema.optional(Schema.String),
});
export type StewardScopeSignals = typeof StewardScopeSignals.Type;

export const StewardExecutionPlan = Schema.Struct({
  requestedTier: StewardRequestedTier,
  effectiveTier: StewardTier,
  floorTier: StewardTier,
  userDowngraded: Schema.optional(Schema.Boolean),
  skipAlignConfirm: Schema.Boolean,
  prototypePolicy: Schema.optional(StewardPrototypePolicy),
  prototypeRequired: Schema.optional(Schema.Boolean),
  prototypeSkipped: Schema.optional(Schema.Boolean),
  designSkipped: Schema.Boolean,
  decisionGateRequired: Schema.Boolean,
  activeReviewerIds: Schema.Array(Schema.String),
  crossReview: Schema.Boolean,
  formalVerify: Schema.Boolean,
  maxAuditCycles: Schema.Number,
  escalated: Schema.Boolean,
  escalationReason: Schema.optional(Schema.NullOr(Schema.String)),
  escalationMode: Schema.optional(
    Schema.NullOr(Schema.Literals(["auto_verify_audit", "paused_confirm"])),
  ),
  auditMode: Schema.optional(StewardAuditMode),
  baseRef: Schema.optional(Schema.String),
  baseCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  startFromOrigin: Schema.optional(Schema.Boolean),
});
export type StewardExecutionPlan = typeof StewardExecutionPlan.Type;

export const StewardDeliveredFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  binary: Schema.optional(Schema.Boolean),
  category: Schema.Literals(["production", "test", "config"]),
});
export type StewardDeliveredFile = typeof StewardDeliveredFile.Type;

export const StewardAttachedThread = Schema.Struct({
  threadId: Schema.String,
  environmentId: Schema.optional(Schema.String),
  title: Schema.String,
});
export type StewardAttachedThread = typeof StewardAttachedThread.Type;

export const StewardAttachedFile = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  summary: Schema.optional(Schema.String),
});
export type StewardAttachedFile = typeof StewardAttachedFile.Type;

export const StewardReviewerSeat = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  model: Schema.optional(ModelSpec),
});
export type StewardReviewerSeat = typeof StewardReviewerSeat.Type;

export const StewardTeamConfig = Schema.Struct({
  version: Schema.Number,
  steward: Schema.optional(ModelSpec),
  coder: Schema.optional(ModelSpec),
  auditor: Schema.optional(ModelSpec),
  reviewers: Schema.Array(StewardReviewerSeat),
  seatPromptProfiles: Schema.optional(Schema.Record(Schema.String, StewardPromptProfile)),
  promptInjectScope: Schema.optional(StewardPromptInjectScope),
});
export type StewardTeamConfig = typeof StewardTeamConfig.Type;

export const StewardDynamicPlan = Schema.Struct({
  round: Schema.optional(Schema.Number),
  crossReview: Schema.Boolean,
  formalVerify: Schema.Boolean,
  tlaScope: Schema.optional(Schema.String),
  verifyPlan: Schema.Array(Schema.String),
  rationale: Schema.String,
  executionPlan: Schema.optional(StewardExecutionPlan),
  scopeSignals: Schema.optional(StewardScopeSignals),
});
export type StewardDynamicPlan = typeof StewardDynamicPlan.Type;

export const StewardAlignViewPayload = Schema.Struct({
  round: Schema.Number,
  requirement: Schema.String,
  project: Schema.String,
  confirmed: Schema.Boolean,
  summary: Schema.String,
  goalPoints: Schema.Array(Schema.String),
  assumptions: Schema.Array(Schema.String),
  outOfScope: Schema.Array(Schema.String),
  plan: StewardDynamicPlan,
  attachedThreads: Schema.optional(Schema.Array(StewardAttachedThread)),
  attachedFiles: Schema.optional(Schema.Array(StewardAttachedFile)),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  executionPlan: Schema.optional(StewardExecutionPlan),
  scopeSignals: Schema.optional(StewardScopeSignals),
  baseRef: Schema.optional(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
});
export type StewardAlignViewPayload = typeof StewardAlignViewPayload.Type;

export const StewardDecisionOption = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  badge: Schema.optional(Schema.String),
  recommended: Schema.Boolean,
  description: Schema.String,
});
export type StewardDecisionOption = typeof StewardDecisionOption.Type;

export const StewardPrototypeScreen = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  summary: Schema.optional(Schema.String),
  attachmentId: Schema.String,
  renderTitle: Schema.String,
  height: Schema.Number,
  locked: Schema.optional(Schema.Boolean),
});
export type StewardPrototypeScreen = typeof StewardPrototypeScreen.Type;

export const StewardPrototypeRevision = Schema.Struct({
  revision: Schema.Number,
  summary: Schema.String,
  screens: Schema.Array(StewardPrototypeScreen),
  feedbackApplied: Schema.optional(Schema.Array(Schema.String)),
  createdAtIso: Schema.optional(Schema.String),
});
export type StewardPrototypeRevision = typeof StewardPrototypeRevision.Type;

export const StewardPrototypeViewPayload = Schema.Struct({
  revision: Schema.Number,
  maxRevisions: Schema.Number,
  summary: Schema.String,
  screens: Schema.Array(StewardPrototypeScreen),
  revisions: Schema.optional(Schema.Array(StewardPrototypeRevision)),
  lockedScreenIds: Schema.Array(Schema.String),
  approved: Schema.Boolean,
  skipped: Schema.optional(Schema.Boolean),
  threadId: Schema.NullOr(Schema.String),
  lockedAtIso: Schema.optional(Schema.String),
  userNote: Schema.optional(Schema.String),
});
export type StewardPrototypeViewPayload = typeof StewardPrototypeViewPayload.Type;

export const StewardDesignHighlight = Schema.Struct({
  title: Schema.String,
  detail: Schema.String,
});
export type StewardDesignHighlight = typeof StewardDesignHighlight.Type;

export const StewardDesignViewPayload = Schema.Struct({
  revision: Schema.Number,
  crossReviewDone: Schema.Boolean,
  formalVerifyDone: Schema.Boolean,
  formalConverged: Schema.optional(Schema.Boolean),
  statesChecked: Schema.optional(Schema.Number),
  interceptedRisksCount: Schema.Number,
  zeroCodeTouched: Schema.Boolean,
  headline: Schema.String,
  highlights: Schema.Array(StewardDesignHighlight),
  decisionQuestion: Schema.Struct({
    prompt: Schema.String,
    rationale: Schema.String,
    options: Schema.Array(StewardDecisionOption),
  }),
  selectedOptionId: Schema.NullOr(Schema.String),
  approved: Schema.Boolean,
  threadIds: Schema.Array(Schema.String),
  skipped: Schema.optional(Schema.Boolean),
});
export type StewardDesignViewPayload = typeof StewardDesignViewPayload.Type;

export const StewardBuildSubStep = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  status: Schema.String,
});
export type StewardBuildSubStep = typeof StewardBuildSubStep.Type;

export const StewardBuildStepEntry = Schema.Struct({
  key: Schema.Literals(["implement", "ce_tests", "runtime_verify", "spec_audit"]),
  status: Schema.Literals(["pending", "running", "completed", "failed", "skipped", "rework"]),
  summary: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  modelLabel: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.String),
  subSteps: Schema.optional(Schema.Array(StewardBuildSubStep)),
});
export type StewardBuildStepEntry = typeof StewardBuildStepEntry.Type;

export const StewardBuildViewPayload = Schema.Struct({
  cycle: Schema.Number,
  fixRound: Schema.Number,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.String,
  commitSha: Schema.NullOr(Schema.String),
  workingTreeClean: Schema.Boolean,
  hasCounterexamples: Schema.Boolean,
  actualWriters: Schema.Array(Schema.String),
  ceTestsPassedSha: Schema.NullOr(Schema.String),
  runtimePassedSha: Schema.NullOr(Schema.String),
  auditPassedSha: Schema.NullOr(Schema.String),
  steps: Schema.Array(StewardBuildStepEntry),
  baseRef: Schema.optional(Schema.String),
  baseCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  executionPlan: Schema.optional(StewardExecutionPlan),
  escalated: Schema.optional(Schema.Boolean),
  escalationReason: Schema.optional(Schema.NullOr(Schema.String)),
  auditVerdict: Schema.optional(Schema.NullOr(StewardAuditVerdict)),
  auditMode: Schema.optional(StewardAuditMode),
  advisoryNotes: Schema.optional(Schema.Array(Schema.String)),
});
export type StewardBuildViewPayload = typeof StewardBuildViewPayload.Type;

export const StewardReportTrustCard = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  statusLabel: Schema.String,
  detail: Schema.String,
  passed: Schema.Boolean,
});
export type StewardReportTrustCard = typeof StewardReportTrustCard.Type;

export const StewardUiScreenshot = Schema.Struct({
  path: Schema.String,
  label: Schema.String,
  caption: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  viewport: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["builtin_browser", "fallback"])),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StewardUiScreenshot = typeof StewardUiScreenshot.Type;

export const StewardUiVisualCheckStatus = Schema.Literals([
  "not_applicable",
  "verified_browser",
  "missing_screenshots",
]);
export type StewardUiVisualCheckStatus = typeof StewardUiVisualCheckStatus.Type;

export const StewardReportViewPayload = Schema.Struct({
  cycle: Schema.Number,
  allPassed: Schema.Boolean,
  delivered: Schema.Boolean,
  deliveredSha: Schema.NullOr(Schema.String),
  commitSha: Schema.optional(Schema.NullOr(Schema.String)),
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.String,
  filesChangedCount: Schema.Number,
  interceptedCount: Schema.Number,
  trustCards: Schema.Array(StewardReportTrustCard),
  highlights: Schema.Array(Schema.String),
  changedFiles: Schema.Array(Schema.String),
  residualRisks: Schema.Array(Schema.String),
  signoffChoice: Schema.NullOr(Schema.String),
  deliveredAtIso: Schema.optional(Schema.String),
  baseRef: Schema.optional(Schema.String),
  baseCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  deliveredFiles: Schema.optional(Schema.Array(StewardDeliveredFile)),
  advisoryNotes: Schema.optional(Schema.Array(Schema.String)),
  auditMode: Schema.optional(StewardAuditMode),
  auditVerdict: Schema.optional(Schema.NullOr(StewardAuditVerdict)),
  executionPlan: Schema.optional(StewardExecutionPlan),
  uiPageFiles: Schema.optional(Schema.Array(Schema.String)),
  uiScreenshots: Schema.optional(Schema.Array(StewardUiScreenshot)),
  uiVisualCheckStatus: Schema.optional(StewardUiVisualCheckStatus),
  uiScreenshotUnavailableReason: Schema.optional(Schema.NullOr(Schema.String)),
  lockedPrototypes: Schema.optional(Schema.Array(StewardPrototypeScreen)),
  coderThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  auditorThreadId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StewardReportViewPayload = typeof StewardReportViewPayload.Type;

export const StewardViewChunk = Schema.Struct({
  stage: StewardViewStage,
  rev: Schema.Number,
  chunkIndex: Schema.Number,
  totalChunks: Schema.Number,
  encoding: Schema.Literals(["json-slice"]),
  slice: Schema.String,
  sourceThreadIds: Schema.Array(Schema.String),
});
export type StewardViewChunk = typeof StewardViewChunk.Type;

export const StewardAlignQuestionData = Schema.Struct({
  round: Schema.Number,
  maxRounds: Schema.Number,
  summary: Schema.String,
  goalPoints: Schema.Array(Schema.String),
  assumptions: Schema.Array(Schema.String),
  outOfScope: Schema.Array(Schema.String),
  planRationale: Schema.optional(Schema.String),
  requestedTier: Schema.optional(StewardRequestedTier),
  recommendedTier: Schema.optional(StewardTier),
  floorTier: Schema.optional(StewardTier),
  scopeSignals: Schema.optional(StewardScopeSignals),
  baseRef: Schema.optional(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  skipAlignOverridden: Schema.optional(Schema.Boolean),
  prototypePolicy: Schema.optional(StewardPrototypePolicy),
  recommendedPrototypeRequired: Schema.optional(Schema.Boolean),
  prototypeScreensHint: Schema.optional(Schema.Array(Schema.String)),
});
export type StewardAlignQuestionData = typeof StewardAlignQuestionData.Type;

export const StewardPrototypeQuestionData = Schema.Struct({
  revision: Schema.Number,
  maxRevisions: Schema.Number,
  summary: Schema.String,
  screens: Schema.Array(StewardPrototypeScreen),
  lockedScreenIds: Schema.optional(Schema.Array(Schema.String)),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StewardPrototypeQuestionData = typeof StewardPrototypeQuestionData.Type;

export const StewardDecisionQuestionData = Schema.Struct({
  revision: Schema.Number,
  maxRevisions: Schema.Number,
  prompt: Schema.String,
  rationale: Schema.String,
  options: Schema.Array(StewardDecisionOption),
});
export type StewardDecisionQuestionData = typeof StewardDecisionQuestionData.Type;

export const StewardEscalationQuestionData = Schema.Struct({
  reason: Schema.String,
  triggerKind: Schema.Literals(["size", "sensitive_path", "skip_align_exceeded"]),
  fromTier: StewardTier,
  toTier: StewardTier,
  filesChangedCount: Schema.Number,
  prodLinesChanged: Schema.Number,
  sensitivePaths: Schema.Array(Schema.String),
  hasDependencyChange: Schema.Boolean,
  baseCommitSha: Schema.NullOr(Schema.String),
  currentCommitSha: Schema.NullOr(Schema.String),
});
export type StewardEscalationQuestionData = typeof StewardEscalationQuestionData.Type;

export const StewardSignoffQuestionData = Schema.Struct({
  cycle: Schema.Number,
  branch: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  commitSha: Schema.optional(Schema.NullOr(Schema.String)),
  filesChangedCount: Schema.optional(Schema.Number),
  interceptedCount: Schema.optional(Schema.Number),
  lateInterjections: Schema.optional(Schema.Array(Schema.String)),
  baseRef: Schema.optional(Schema.String),
  baseCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  advisoryNotes: Schema.optional(Schema.Array(Schema.String)),
  auditMode: Schema.optional(StewardAuditMode),
  uiPageFiles: Schema.optional(Schema.Array(Schema.String)),
  uiScreenshots: Schema.optional(Schema.Array(StewardUiScreenshot)),
  uiVisualCheckStatus: Schema.optional(StewardUiVisualCheckStatus),
  uiScreenshotUnavailableReason: Schema.optional(Schema.NullOr(Schema.String)),
  lockedPrototypes: Schema.optional(Schema.Array(StewardPrototypeScreen)),
  coderThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  auditorThreadId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StewardSignoffQuestionData = typeof StewardSignoffQuestionData.Type;

export const StewardRecoverQuestionData = Schema.Struct({
  recoverStep: Schema.String,
  failedStepPath: Schema.String,
  attemptCount: Schema.Number,
  maxRecover: Schema.Number,
  stage: Schema.String,
  seatRole: Schema.NullOr(Schema.String),
  failureReason: Schema.String,
  failedThreadId: Schema.NullOr(Schema.String),
  failedEnvironment: Schema.NullOr(Schema.String),
  currentModel: Schema.NullOr(ModelSpec),
  forbidModelKeys: Schema.Array(Schema.String),
  canSkip: Schema.Boolean,
  canRollback: Schema.Boolean,
  previousError: Schema.optional(Schema.String),
  recoverMode: Schema.optional(Schema.Literals(["step_failure", "rework_exhausted"])),
  blockingFindings: Schema.optional(Schema.Array(Schema.String)),
  canAddCycle: Schema.optional(Schema.Boolean),
  canSwitchAuditor: Schema.optional(Schema.Boolean),
  canApproveWithRisks: Schema.optional(Schema.Boolean),
  auditorModel: Schema.optional(Schema.NullOr(ModelSpec)),
  forbidAuditorModelKeys: Schema.optional(Schema.Array(Schema.String)),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  commitSha: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StewardRecoverQuestionData = typeof StewardRecoverQuestionData.Type;

export const StewardRunResult = Schema.Struct({
  version: Schema.Number,
  runId: Schema.String,
  project: Schema.String,
  requirement: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
  deliveredSha: Schema.String,
  signoffChoice: Schema.String,
  actualWriters: Schema.Array(Schema.String),
  auditorModelKey: Schema.String,
  cycle: Schema.Number,
  baseRef: Schema.optional(Schema.String),
  baseCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  effectiveTier: Schema.optional(StewardTier),
  auditMode: Schema.optional(StewardAuditMode),
});
export type StewardRunResult = typeof StewardRunResult.Type;

export const decodeStewardTeamConfigOption = Schema.decodeUnknownOption(StewardTeamConfig);
export const decodeStewardPlanOption = Schema.decodeUnknownOption(StewardDynamicPlan);
export const decodeStewardAlignViewOption = Schema.decodeUnknownOption(StewardAlignViewPayload);
export const decodeStewardPrototypeViewOption = Schema.decodeUnknownOption(
  StewardPrototypeViewPayload,
);
export const decodeStewardDesignViewOption = Schema.decodeUnknownOption(StewardDesignViewPayload);
export const decodeStewardBuildViewOption = Schema.decodeUnknownOption(StewardBuildViewPayload);
export const decodeStewardReportViewOption = Schema.decodeUnknownOption(StewardReportViewPayload);
export const decodeStewardViewChunkOption = Schema.decodeUnknownOption(StewardViewChunk);
export const decodeStewardAlignQuestionOption =
  Schema.decodeUnknownOption(StewardAlignQuestionData);
export const decodeStewardPrototypeQuestionOption = Schema.decodeUnknownOption(
  StewardPrototypeQuestionData,
);
export const decodeStewardDecisionQuestionOption = Schema.decodeUnknownOption(
  StewardDecisionQuestionData,
);
export const decodeStewardEscalationQuestionOption = Schema.decodeUnknownOption(
  StewardEscalationQuestionData,
);
export const decodeStewardSignoffQuestionOption = Schema.decodeUnknownOption(
  StewardSignoffQuestionData,
);
export const decodeStewardRecoverQuestionOption = Schema.decodeUnknownOption(
  StewardRecoverQuestionData,
);
export const decodeStewardRunResultOption = Schema.decodeUnknownOption(StewardRunResult);

export function decodeStewardView<A>(
  data: unknown,
  decode: (input: unknown) => Option.Option<A>,
): A | null {
  const decoded = decode(data);
  return Option.isSome(decoded) ? decoded.value : null;
}
