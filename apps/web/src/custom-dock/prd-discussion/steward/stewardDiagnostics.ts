import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StewardStatus, WorkflowRun, WorkflowStep } from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { useGT } from "gt-react";

import type { useDockCopy } from "../../host/panelContext";
import { formatRecoveryFailureReason } from "../execution/recoveryFormatting";
import { ModelSpec } from "../schemas";
import type { StewardFailureClass } from "./stewardSchemas";
import { isPreflightStepPath, parseStewardStepName } from "./stewardSteps";

export type StewardFailureKind =
  | "timeout"
  | "missing_result"
  | "unverified_workspace"
  | "launch_unknown"
  | "dispatch_not_started"
  | "other";

export interface StewardFailureDiagnostic {
  readonly kind: StewardFailureKind;
  readonly stepName: string | null;
  readonly logicalStep: string | null;
  readonly attempts: number | null;
  readonly threadStarted: boolean | null;
  readonly detail: string | null;
}

export interface StewardStartedThreadRef {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly stepName: string | null;
}

const UNVERIFIED_WORKSPACE_RE =
  /refusing an unverified workspace|unverified workspace|workspace quarantined|termination unconfirmed|工作区未确认|工作区未核验|工作区已隔离/i;
const DISPATCH_NOT_STARTED_RE =
  /the agent could not be started:|no authoritative local steward context|workspace already in use|unowned steward thread|stale dispatch|manual handback permits verification only|steward is (?:paused|takeover|stopping|consent|awaiting_human|signing|delivered)\b|当前步骤未成功启动|派发未启动|未能启动/i;
const TIMEOUT_RE =
  /it was not done after\b|\btimed\s*out\b|\btimeout(?:exception)?\b|恢复确认超时|执行超时|已超时/i;
const MISSING_RESULT_RE =
  /the agent did not return a result|ended with none accepted|ended without an accepted result|ended without its result|without submitting an accepted result|did not return a result|未返回结果|未提交结果|缺回执|缺少结果/i;

const AUTO_CONTINUED_PREFIX = "自动续做一次后仍未通过。";
const START_FAILED_PREFIX = "the agent could not be started: ";
const EXACT_MISSING_RESULT = "the agent did not return a result: its turn ended with none accepted";

const decodeModelSpecOption = Schema.decodeUnknownOption(ModelSpec);

function isCancelledStepDetail(detail: string | null | undefined): boolean {
  return (detail ?? "").trim().toLowerCase() === "cancelled";
}

export function stripStewardRetrySuffix(stepName: string): string {
  return stepName.replace(/\/retry\/\d+$/, "");
}

function isBookkeepingStepName(name: string): boolean {
  if (name === "onEnd") return true;
  if (name.startsWith("view/") || name.startsWith("steward/checkpoint/")) return true;
  const parsed = parseStewardStepName(name);
  return parsed?.kind === "view_chunk" || parsed?.kind === "drain" || parsed?.kind === "recover";
}

function stepStageGroup(name: string): string {
  const parsed = parseStewardStepName(name);
  if (parsed !== null) {
    if (parsed.kind === "design_proposal") return `design/proposal/${parsed.rev}`;
    if (parsed.kind === "design_cross_review") return `design/cross-review/${parsed.rev}`;
  }
  if (name.startsWith("git-check/audit-diff/")) {
    return stripStewardRetrySuffix(name.slice("git-check/audit-diff/".length));
  }
  if (name.startsWith("git-check/")) {
    return stripStewardRetrySuffix(name.slice("git-check/".length));
  }
  return stripStewardRetrySuffix(name);
}

export function classifyStewardFailure(
  detail: string | null | undefined,
  options?: {
    readonly stepKind?: WorkflowStep["kind"] | null | undefined;
    readonly threadStarted?: boolean | null | undefined;
    readonly isReworkExhausted?: boolean | undefined;
  },
): StewardFailureKind {
  if (options?.isReworkExhausted === true) return "other";
  const text = (detail ?? "").trim();
  if (text !== "") {
    if (/launch outcome unknown:|stale launch/i.test(text)) return "launch_unknown";
    if (UNVERIFIED_WORKSPACE_RE.test(text)) return "unverified_workspace";
    if (DISPATCH_NOT_STARTED_RE.test(text)) return "dispatch_not_started";
    if (TIMEOUT_RE.test(text)) return "timeout";
    if (MISSING_RESULT_RE.test(text)) return "missing_result";
  }
  if (options?.stepKind === "agent" && options.threadStarted === false) {
    return "dispatch_not_started";
  }
  return "other";
}

function toStepFailureDiagnostic(step: WorkflowStep): StewardFailureDiagnostic {
  const threadStarted = typeof step.threadId === "string" && step.threadId.trim() !== "";
  const detail =
    typeof step.detail === "string" && step.detail.trim() !== "" ? step.detail.trim() : null;
  const trackedThreadStarted = step.kind === "agent" ? threadStarted : null;
  const kind = classifyStewardFailure(detail, {
    stepKind: step.kind,
    threadStarted: trackedThreadStarted,
  });
  return {
    kind,
    stepName: step.name,
    logicalStep: stripStewardRetrySuffix(step.name),
    attempts: step.attempts > 0 ? step.attempts : null,
    threadStarted: kind === "launch_unknown" ? null : trackedThreadStarted,
    detail,
  };
}

export function resolveLatestFailureDiagnostic(params: {
  readonly run: WorkflowRun;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly stewardStatus: StewardStatus | null;
}): StewardFailureDiagnostic | null {
  const { run, steps, stewardStatus } = params;
  if (run.status === "completed" || run.status === "skipped") {
    return null;
  }

  let lastNonEndStep: WorkflowStep | null = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidate = steps[i]!;
    if (candidate.name !== "onEnd") {
      lastNonEndStep = candidate;
      break;
    }
  }
  if (
    lastNonEndStep !== null &&
    isBookkeepingStepName(lastNonEndStep.name) &&
    lastNonEndStep.status === "failed" &&
    !isCancelledStepDetail(lastNonEndStep.detail)
  ) {
    return toStepFailureDiagnostic(lastNonEndStep);
  }

  let frontierStep: WorkflowStep | null = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidate = steps[i]!;
    if (!isBookkeepingStepName(candidate.name)) {
      frontierStep = candidate;
      break;
    }
  }

  if (frontierStep !== null) {
    const frontierGroup = stepStageGroup(frontierStep.name);
    const latestByLogicalStep = new Map<string, WorkflowStep>();
    for (const step of steps) {
      if (isBookkeepingStepName(step.name)) continue;
      if (stepStageGroup(step.name) !== frontierGroup) continue;
      const logical = stripStewardRetrySuffix(step.name);
      latestByLogicalStep.delete(logical);
      latestByLogicalStep.set(logical, step);
    }

    let latestFailed: WorkflowStep | null = null;
    for (const step of latestByLogicalStep.values()) {
      if (step.status === "failed" && !isCancelledStepDetail(step.detail)) {
        latestFailed = step;
      }
    }
    if (latestFailed !== null) {
      if (
        latestFailed.kind === "agent" &&
        !latestFailed.threadId &&
        stewardStatus?.phase === "awaiting_human" &&
        stewardStatus.reason?.startsWith("Launch outcome unknown:")
      ) {
        return toStepFailureDiagnostic({ ...latestFailed, detail: stewardStatus.reason });
      }
      return toStepFailureDiagnostic(latestFailed);
    }
  }

  const runDetail =
    typeof run.detail === "string" && run.detail.trim() !== "" ? run.detail.trim() : null;
  if (run.status === "paused" && runDetail !== null) {
    return {
      kind: classifyStewardFailure(runDetail),
      stepName: null,
      logicalStep: null,
      attempts: null,
      threadStarted: null,
      detail: runDetail,
    };
  }

  const stewardReason =
    stewardStatus?.phase === "awaiting_human" &&
    typeof stewardStatus.reason === "string" &&
    stewardStatus.reason.trim() !== ""
      ? stewardStatus.reason.trim()
      : null;
  if (stewardReason !== null) {
    return {
      kind: classifyStewardFailure(stewardReason),
      stepName: null,
      logicalStep: null,
      attempts: null,
      threadStarted: null,
      detail: stewardReason,
    };
  }

  if ((run.status === "stopped" || run.status === "cancelled") && runDetail !== null) {
    const detailKind = classifyStewardFailure(runDetail);
    if (detailKind !== "other") {
      return {
        kind: detailKind,
        stepName: null,
        logicalStep: null,
        attempts: null,
        threadStarted: null,
        detail: runDetail,
      };
    }
  }

  return null;
}

export function collectStartedStewardThreads(params: {
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly defaultEnvironmentId: EnvironmentId;
  readonly fallbackThreadIds?: ReadonlyArray<string | null | undefined>;
}): ReadonlyArray<StewardStartedThreadRef> {
  const byId = new Map<string, StewardStartedThreadRef>();
  for (const step of params.steps) {
    const rawId = typeof step.threadId === "string" ? step.threadId.trim() : "";
    if (rawId === "") continue;
    const envId = step.environmentId
      ? EnvironmentId.make(step.environmentId)
      : params.defaultEnvironmentId;
    const existing = byId.get(rawId);
    if (existing === undefined) {
      byId.set(rawId, {
        threadId: ThreadId.make(rawId),
        environmentId: envId,
        stepName: step.name,
      });
    }
  }
  for (const raw of params.fallbackThreadIds ?? []) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed === "" || byId.has(trimmed)) continue;
    byId.set(trimmed, {
      threadId: ThreadId.make(trimmed),
      environmentId: params.defaultEnvironmentId,
      stepName: null,
    });
  }
  return Array.from(byId.values());
}

export function resolveSwitchedSeatModels(steps: ReadonlyArray<WorkflowStep>): {
  readonly coder?: ModelSpec | undefined;
  readonly auditor?: ModelSpec | undefined;
} {
  let coder: ModelSpec | undefined;
  let auditor: ModelSpec | undefined;
  for (const step of steps) {
    if (step.status !== "completed" || step.result === null || typeof step.result !== "object") {
      continue;
    }
    const parsed = parseStewardStepName(step.name);
    if (parsed?.kind !== "recover") continue;
    const record = step.result as { readonly choice?: unknown; readonly reason?: unknown };
    if (
      (record.choice !== "switch_model" && record.choice !== "switch_auditor") ||
      typeof record.reason !== "string" ||
      record.reason.trim() === ""
    ) {
      continue;
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(record.reason) as unknown;
    } catch {
      continue;
    }
    const decoded = decodeModelSpecOption(rawJson);
    if (Option.isNone(decoded)) continue;
    const failedParsed = parseStewardStepName(parsed.failedStepPath);
    if (
      record.choice === "switch_auditor" ||
      failedParsed?.kind === "build_spec_audit" ||
      parsed.failedStepPath.startsWith("build/spec-audit/")
    ) {
      auditor = decoded.value;
    } else if (
      failedParsed?.kind !== "build_evidence_verify" &&
      !isPreflightStepPath(parsed.failedStepPath) &&
      parsed.failedStepPath.startsWith("build/")
    ) {
      coder = decoded.value;
    }
  }
  return { coder, auditor };
}

export function detectStewardFailureClass(
  detail: string | null | undefined,
  explicit?: StewardFailureClass | null | undefined,
): StewardFailureClass | null {
  if (explicit) return explicit;
  const text = (detail ?? "").trim();
  if (text === "") return null;
  if (/WORKFLOW_VERSION_DRIFT/i.test(text)) return "WORKFLOW_VERSION_DRIFT";
  if (/USER_CONTROL_INTERRUPT/i.test(text)) return "USER_CONTROL_INTERRUPT";
  if (
    /ENVIRONMENT_FAILURE|NOT_A_GIT_REPOSITORY|NO_VALID_BASELINE_COMMIT|WORKTREE_UNAVAILABLE/i.test(
      text,
    )
  ) {
    return "ENVIRONMENT_FAILURE";
  }
  if (/CONFIRMED_REGRESSION/i.test(text)) return "CONFIRMED_REGRESSION";
  if (/STAGE_PRECONDITION_UNMET/i.test(text)) return "STAGE_PRECONDITION_UNMET";
  if (/PROTOCOL_SCHEMA_ERROR/i.test(text)) return "PROTOCOL_SCHEMA_ERROR";
  if (/MISSING_OR_INVALID_EVIDENCE/i.test(text)) return "MISSING_OR_INVALID_EVIDENCE";
  if (/PRODUCT_VIOLATION/i.test(text)) return "PRODUCT_VIOLATION";
  return null;
}

export function stewardFailureClassLabel(
  failureClass: StewardFailureClass,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (failureClass) {
    case "PRODUCT_VIOLATION":
      return copy.stewardFailureClassProductViolation;
    case "MISSING_OR_INVALID_EVIDENCE":
      return copy.stewardFailureClassMissingEvidence;
    case "STAGE_PRECONDITION_UNMET":
      return copy.stewardFailureClassStagePrecondition;
    case "ENVIRONMENT_FAILURE":
      return copy.stewardFailureClassEnvironmentFailure;
    case "PROTOCOL_SCHEMA_ERROR":
      return copy.stewardFailureClassProtocolSchema;
    case "CONFIRMED_REGRESSION":
      return copy.stewardFailureClassConfirmedRegression;
    case "WORKFLOW_VERSION_DRIFT":
      return copy.stewardFailureClassVersionDrift;
    case "USER_CONTROL_INTERRUPT":
      return copy.stewardFailureClassUserInterrupt;
  }
}

export function stewardFailureClassBadgeVariant(
  failureClass: StewardFailureClass,
): "destructive" | "error" | "warning" | "secondary" {
  switch (failureClass) {
    case "ENVIRONMENT_FAILURE":
    case "WORKFLOW_VERSION_DRIFT":
      return "destructive";
    case "PRODUCT_VIOLATION":
    case "CONFIRMED_REGRESSION":
      return "error";
    case "MISSING_OR_INVALID_EVIDENCE":
    case "STAGE_PRECONDITION_UNMET":
    case "PROTOCOL_SCHEMA_ERROR":
      return "warning";
    case "USER_CONTROL_INTERRUPT":
      return "secondary";
  }
}

export function stewardFailureKindLabel(
  kind: StewardFailureKind,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (kind) {
    case "timeout":
      return copy.stewardFailureKindTimeout;
    case "missing_result":
      return copy.stewardFailureKindMissingResult;
    case "unverified_workspace":
      return copy.stewardFailureKindUnverifiedWorkspace;
    case "launch_unknown":
      return copy.stewardFailureKindLaunchUnknown;
    case "dispatch_not_started":
      return copy.stewardFailureKindDispatchNotStarted;
    case "other":
      return copy.stewardFailureKindOther;
  }
}

export function stewardFailureBadgeVariant(
  kind: StewardFailureKind,
): "error" | "warning" | "secondary" {
  switch (kind) {
    case "unverified_workspace":
    case "launch_unknown":
    case "dispatch_not_started":
      return "error";
    case "timeout":
    case "missing_result":
      return "warning";
    case "other":
      return "secondary";
  }
}

export function formatStewardStepDisplay(
  stepName: string,
  copy: ReturnType<typeof useDockCopy>,
): string {
  const parsed = parseStewardStepName(stepName);
  let title = copy.stewardStepGeneric;
  if (parsed !== null) {
    switch (parsed.kind) {
      case "preflight_workspace":
        title = copy.stewardStepPreflightWorkspace;
        break;
      case "align_brief":
        title = copy.stewardStepAlignBrief;
        break;
      case "prototype_draft":
        title = copy.stewardStepPrototypeDraft;
        break;
      case "prototype_confirm":
        title = copy.stewardStepPrototypeConfirm;
        break;
      case "design_proposal":
        title = copy.stewardStepDesignProposal;
        break;
      case "design_cross_review":
        title = copy.stewardStepDesignCrossReview;
        break;
      case "design_tla":
        title = copy.stewardStepDesignTla;
        break;
      case "design_synthesis":
        title = copy.stewardStepDesignSynthesis;
        break;
      case "build_implement":
        title = copy.stewardBuildStepImplementTitle;
        break;
      case "build_ce_tests":
        title = copy.stewardBuildStepCeTitle;
        break;
      case "build_host_verify":
        title = copy.stewardBuildStepHostVerifyTitle;
        break;
      case "build_runtime_verify":
        title = copy.stewardBuildStepVerifyTitle;
        break;
      case "build_evidence_verify":
        title = copy.stewardStepEvidenceVerify;
        break;
      case "build_spec_audit":
        title = copy.stewardBuildStepAuditTitle;
        break;
      case "report_assemble":
        title = copy.stewardStepReportAssemble;
        break;
      case "report_deliver":
        title = copy.stewardStepReportDeliver;
        break;
      case "recover":
        if (isPreflightStepPath(parsed.failedStepPath)) {
          title = copy.stewardStepPreflightRecover;
        }
        break;
      default:
        break;
    }
    if ("sliceId" in parsed && parsed.sliceId !== undefined) {
      title = copy.stewardStepSlicePrefix
        .replace("{slice}", parsed.sliceId)
        .replace("{step}", title);
    } else if ("integration" in parsed && parsed.integration === true) {
      title = copy.stewardStepIntegrationPrefix.replace("{step}", title);
    }
  }
  return `${title} (${stepName})`;
}

export function formatStewardFailureDetail(params: {
  readonly kind: StewardFailureKind;
  readonly detail: string | null;
  readonly copy: ReturnType<typeof useDockCopy>;
  readonly gt?: ReturnType<typeof useGT> | undefined;
}): string {
  const { kind, copy, gt } = params;
  const raw = (params.detail ?? "").trim();
  const autoContinued = raw.startsWith(AUTO_CONTINUED_PREFIX);
  const inner = autoContinued ? raw.slice(AUTO_CONTINUED_PREFIX.length).trim() : raw;

  let formatted: string;
  switch (kind) {
    case "launch_unknown":
      formatted = `${copy.stewardFailureDescLaunchUnknown} (${inner})`;
      break;
    case "unverified_workspace":
      formatted =
        inner !== "" && inner !== copy.stewardFailureDescUnverifiedWorkspace
          ? `${copy.stewardFailureDescUnverifiedWorkspace} (${inner})`
          : copy.stewardFailureDescUnverifiedWorkspace;
      break;
    case "missing_result":
      formatted =
        inner === "" || inner.toLowerCase() === EXACT_MISSING_RESULT
          ? copy.stewardFailureDescMissingResult
          : `${copy.stewardFailureDescMissingResult} (${inner})`;
      break;
    case "timeout": {
      const localizedInner =
        gt !== undefined && inner !== "" ? formatRecoveryFailureReason(inner, gt) : inner;
      formatted =
        localizedInner !== "" && localizedInner !== copy.stewardFailureDescTimeout
          ? `${copy.stewardFailureDescTimeout} (${localizedInner})`
          : copy.stewardFailureDescTimeout;
      break;
    }
    case "dispatch_not_started": {
      const stripped = inner.toLowerCase().startsWith(START_FAILED_PREFIX)
        ? inner.slice(START_FAILED_PREFIX.length).trim()
        : inner;
      formatted =
        stripped !== "" && stripped !== copy.stewardFailureDescDispatchNotStarted
          ? `${copy.stewardFailureDescDispatchNotStarted} (${stripped})`
          : copy.stewardFailureDescDispatchNotStarted;
      break;
    }
    case "other":
      formatted = gt !== undefined && inner !== "" ? formatRecoveryFailureReason(inner, gt) : inner;
      break;
  }

  return autoContinued
    ? copy.stewardFailureAutoContinuedPrefix.replace("{detail}", formatted)
    : formatted;
}
