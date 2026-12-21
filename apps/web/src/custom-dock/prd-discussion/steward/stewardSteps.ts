import { DEFAULT_VARIANT_CHOICE_ID } from "@t3tools/shared/model";
import * as Option from "effect/Option";

import type { ModelSpec } from "../schemas";
import { normalizeStewardModelTail } from "./promptProfiles";
import {
  decodeStewardViewChunkOption,
  type StewardReviewerSeat,
  type StewardTeamConfig,
  type StewardTier,
  type StewardViewChunk,
  type StewardViewStage,
} from "./stewardSchemas";

const STEWARD_BOUNDS = {
  maxAlign: 2,
  maxPrototypeRev: 4,
  maxDesignRev: 2,
  maxTlaAttempt: 3,
  maxRuntimeFix: 3,
  maxAuditCycle: 2,
  maxRecoverPerStep: 6,
} as const;

export const STEWARD_INIT_STEP = "run/init";

export function isPreflightStepPath(stepPath: string): boolean {
  return stepPath === "preflight" || stepPath.startsWith("preflight/");
}

export function formatAlignBriefStep(round: number, retryAttempt?: number): string {
  const base = `align/brief/${round}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatAlignConfirmStep(round: number): string {
  return `align/confirm/${round}`;
}

export function formatPrototypeDraftStep(rev: number, retryAttempt?: number): string {
  const base = `prototype/draft/${rev}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatPrototypeConfirmStep(rev: number): string {
  return `prototype/confirm/${rev}`;
}

export function formatDesignProposalStep(
  rev: number,
  seatId: string,
  retryAttempt?: number,
): string {
  const base = `design/proposal/${rev}/${seatId}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatDesignCrossReviewStep(
  rev: number,
  seatId: string,
  retryAttempt?: number,
): string {
  const base = `design/cross-review/${rev}/${seatId}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatDesignTlaStep(rev: number, attempt: number, retryAttempt?: number): string {
  const base = `design/tla/${rev}/${attempt}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatDesignSynthesisStep(rev: number, retryAttempt?: number): string {
  const base = `design/synthesis/${rev}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatDecisionStep(rev: number): string {
  return `decision/${rev}`;
}

export function formatBuildImplementStep(cycle: number, retryAttempt?: number): string {
  const base = `build/implement/${cycle}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatBuildCeTestsStep(cycle: number, retryAttempt?: number): string {
  const base = `build/ce-tests/${cycle}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatBuildRuntimeVerifyStep(
  cycle: number,
  fixRound: number,
  retryAttempt?: number,
): string {
  const base = `build/runtime-verify/${cycle}/${fixRound}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatBuildSpecAuditStep(cycle: number, retryAttempt?: number): string {
  const base = `build/spec-audit/${cycle}`;
  return retryAttempt !== undefined && retryAttempt > 0 ? `${base}/retry/${retryAttempt}` : base;
}

export function formatReportAssembleStep(cycle: number): string {
  return `report/assemble/${cycle}`;
}

export function formatSignoffStep(cycle: number): string {
  return `signoff/${cycle}`;
}

export function formatReportDeliverStep(cycle: number): string {
  return `report/deliver/${cycle}`;
}

export function formatRecoverStep(failedStepPath: string, k: number): string {
  const cleanPath = failedStepPath.replace(/^\/+|\/+$/g, "");
  if (cleanPath === "") {
    throw new Error("failedStepPath must be non-empty.");
  }
  if (!Number.isInteger(k) || k < 1 || k > STEWARD_BOUNDS.maxRecoverPerStep) {
    throw new Error(
      `Recovery attempt k must be an integer in 1..${STEWARD_BOUNDS.maxRecoverPerStep}, got ${k}.`,
    );
  }
  return `recover/${cleanPath}/${k}`;
}

export function formatViewChunkStep(
  stage: StewardViewStage,
  rev: number,
  chunkIndex: number,
): string {
  if (!Number.isInteger(rev) || rev < 1) {
    throw new Error(`View revision must be a positive integer, got ${rev}.`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`View chunkIndex must be a non-negative integer, got ${chunkIndex}.`);
  }
  return `view/${stage}/r${rev}/chunk/${chunkIndex}`;
}

export function formatDrainStep(checkpointId: string, k: number): string {
  const clean = checkpointId.replace(/^\/+|\/+$/g, "");
  if (clean === "") {
    throw new Error("checkpointId must be non-empty.");
  }
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`Drain sequence k must be a positive integer, got ${k}.`);
  }
  return `${clean}/drain/${k}`;
}

export type ParsedStewardStep =
  | { readonly kind: "init" }
  | { readonly kind: "preflight_workspace"; readonly retryAttempt: number }
  | { readonly kind: "align_brief"; readonly round: number; readonly retryAttempt: number }
  | { readonly kind: "align_confirm"; readonly round: number }
  | { readonly kind: "prototype_draft"; readonly rev: number; readonly retryAttempt: number }
  | { readonly kind: "prototype_confirm"; readonly rev: number }
  | {
      readonly kind: "design_proposal";
      readonly rev: number;
      readonly seatId: string;
      readonly retryAttempt: number;
    }
  | {
      readonly kind: "design_cross_review";
      readonly rev: number;
      readonly seatId: string;
      readonly retryAttempt: number;
    }
  | {
      readonly kind: "design_tla";
      readonly rev: number;
      readonly attempt: number;
      readonly retryAttempt: number;
    }
  | { readonly kind: "design_synthesis"; readonly rev: number; readonly retryAttempt: number }
  | { readonly kind: "decision"; readonly rev: number }
  | {
      readonly kind: "escalation_confirm";
      readonly detail: string;
      readonly cycle: number | null;
    }
  | {
      readonly kind: "build_implement";
      readonly cycle: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
      readonly integration?: true;
    }
  | {
      readonly kind: "build_ce_tests";
      readonly cycle: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
    }
  | {
      readonly kind: "build_host_verify";
      readonly cycle: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
      readonly integration?: true;
    }
  | {
      readonly kind: "build_runtime_verify";
      readonly cycle: number;
      readonly fixRound: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
      readonly integration?: true;
    }
  | {
      readonly kind: "build_evidence_verify";
      readonly cycle: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
      readonly integration?: true;
    }
  | {
      readonly kind: "build_spec_audit";
      readonly cycle: number;
      readonly retryAttempt: number;
      readonly sliceId?: string;
      readonly integration?: true;
    }
  | { readonly kind: "report_assemble"; readonly cycle: number }
  | { readonly kind: "signoff"; readonly cycle: number }
  | { readonly kind: "report_deliver"; readonly cycle: number }
  | { readonly kind: "recover"; readonly failedStepPath: string; readonly k: number }
  | {
      readonly kind: "view_chunk";
      readonly stage: StewardViewStage;
      readonly rev: number;
      readonly chunkIndex: number;
    }
  | { readonly kind: "drain"; readonly checkpointId: string; readonly k: number };

const PREFLIGHT_WORKSPACE_RE = /^preflight\/workspace(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const ALIGN_BRIEF_RE = /^align\/brief\/(\d+)(?:\/retry\/(\d+))?$/;
const ALIGN_CONFIRM_RE = /^align\/confirm\/(\d+)$/;
const PROTOTYPE_DRAFT_RE = /^prototype\/draft\/(\d+)(?:\/retry\/(\d+))?$/;
const PROTOTYPE_CONFIRM_RE = /^prototype\/confirm\/(\d+)$/;
const DESIGN_PROPOSAL_RE = /^design\/proposal\/(\d+)\/([a-zA-Z0-9_-]+)(?:\/retry\/(\d+))?$/;
const DESIGN_CROSS_REVIEW_RE = /^design\/cross-review\/(\d+)\/([a-zA-Z0-9_-]+)(?:\/retry\/(\d+))?$/;
const DESIGN_TLA_RE = /^design\/tla\/(\d+)\/(\d+)(?:\/retry\/(\d+))?$/;
const DESIGN_SYNTHESIS_RE = /^design\/synthesis\/(\d+)(?:\/retry\/(\d+))?$/;
const DECISION_RE = /^decision\/(\d+)$/;
const ESCALATION_CONFIRM_RE = /^escalation\/confirm\/(.+)$/;
const BUILD_IMPLEMENT_RE = /^build\/implement\/(\d+)(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_IMPLEMENT_VERIFY_RE =
  /^build\/implement-verify\/(\d+)(?:\/(\d+))?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_CE_TESTS_RE = /^build\/ce-tests\/(\d+)(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_HOST_VERIFY_RE = /^build\/host-verify\/(\d+)(?:\/retry\/(\d+))?$/;
const BUILD_RUNTIME_VERIFY_RE =
  /^build\/runtime-verify\/(\d+)\/(\d+)(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_EVIDENCE_VERIFY_RE =
  /^build\/evidence-verify(?:\/(\d+))?(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const BUILD_SPEC_AUDIT_RE = /^build\/spec-audit\/(\d+)(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_IMPLEMENT_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/(?:implement|implement-verify)(?:\/(\d+))?(?:\/\d+)?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_CE_TESTS_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/ce-tests(?:\/(\d+))?(?:\/\d+)?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_HOST_VERIFY_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/host-verify(?:\/(\d+))?(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_RUNTIME_VERIFY_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/runtime-verify(?:\/(\d+))?(?:\/(\d+))?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_EVIDENCE_VERIFY_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/evidence-verify(?:\/(\d+))?(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const BUILD_SLICE_SPEC_AUDIT_RE =
  /^build\/slice\/([a-zA-Z0-9_-]+)\/spec-audit(?:\/(\d+))?(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const BUILD_INTEGRATION_IMPLEMENT_RE =
  /^build\/integration\/(?:implement|implement-verify)(?:\/(\d+))?(?:\/\d+)?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_INTEGRATION_HOST_VERIFY_RE =
  /^build\/integration\/host-verify(?:\/(\d+))?(?:\/retry\/(\d+))?$/;
const BUILD_INTEGRATION_RUNTIME_VERIFY_RE =
  /^build\/integration\/runtime-verify(?:\/(\d+))?(?:\/(\d+))?(?:\/part\/[1-9]\d*)?(?:\/retry\/(\d+))?$/;
const BUILD_INTEGRATION_EVIDENCE_VERIFY_RE =
  /^build\/integration\/evidence-verify(?:\/(\d+))?(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const BUILD_INTEGRATION_SPEC_AUDIT_RE =
  /^build\/integration\/spec-audit(?:\/(\d+))?(?:\/\d+)?(?:\/retry\/(\d+))?$/;
const REPORT_ASSEMBLE_RE = /^report\/assemble\/(\d+)$/;
const SIGNOFF_RE = /^signoff\/(\d+)(?:\/late-check(?:\/\d+)?)?$/;
const REPORT_DELIVER_RE = /^report\/deliver\/(\d+)$/;
const RECOVER_RE = /^recover\/(.+)\/(\d+)$/;
const VIEW_CHUNK_RE = /^view\/(plan|align|prototype|design|build|report)\/r(\d+)\/chunk\/(\d+)$/;
const DRAIN_RE = /^(.+)\/drain\/(\d+)$/;
const SUPERSEDED_SUFFIX_RE = /\/superseded\/\d+(?=\/(?:retry|superseded)\/\d+|$)/g;

function parseOptionalInt(raw: string | undefined, fallback = 0): number {
  return raw === undefined ? fallback : Number.parseInt(raw, 10);
}

export function parseStewardStepName(name: string): ParsedStewardStep | null {
  if (name === STEWARD_INIT_STEP) return { kind: "init" };

  let match = VIEW_CHUNK_RE.exec(name);
  if (match !== null) {
    return {
      kind: "view_chunk",
      stage: match[1] as StewardViewStage,
      rev: Number.parseInt(match[2]!, 10),
      chunkIndex: Number.parseInt(match[3]!, 10),
    };
  }

  match = RECOVER_RE.exec(name);
  if (match !== null) {
    return {
      kind: "recover",
      failedStepPath: match[1]!,
      k: Number.parseInt(match[2]!, 10),
    };
  }

  match = DRAIN_RE.exec(name);
  if (match !== null) {
    return {
      kind: "drain",
      checkpointId: match[1]!,
      k: Number.parseInt(match[2]!, 10),
    };
  }

  const normalized = name.replace(SUPERSEDED_SUFFIX_RE, "");

  match = PREFLIGHT_WORKSPACE_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "preflight_workspace",
      retryAttempt: parseOptionalInt(match[1]),
    };
  }

  match = ALIGN_BRIEF_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "align_brief",
      round: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = ALIGN_CONFIRM_RE.exec(normalized);
  if (match !== null) {
    return { kind: "align_confirm", round: Number.parseInt(match[1]!, 10) };
  }

  match = PROTOTYPE_DRAFT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "prototype_draft",
      rev: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = PROTOTYPE_CONFIRM_RE.exec(normalized);
  if (match !== null) {
    return { kind: "prototype_confirm", rev: Number.parseInt(match[1]!, 10) };
  }

  match = DESIGN_PROPOSAL_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "design_proposal",
      rev: Number.parseInt(match[1]!, 10),
      seatId: match[2]!,
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = DESIGN_CROSS_REVIEW_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "design_cross_review",
      rev: Number.parseInt(match[1]!, 10),
      seatId: match[2]!,
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = DESIGN_TLA_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "design_tla",
      rev: Number.parseInt(match[1]!, 10),
      attempt: Number.parseInt(match[2]!, 10),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = DESIGN_SYNTHESIS_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "design_synthesis",
      rev: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = DECISION_RE.exec(normalized);
  if (match !== null) {
    return { kind: "decision", rev: Number.parseInt(match[1]!, 10) };
  }

  match = ESCALATION_CONFIRM_RE.exec(normalized);
  if (match !== null) {
    const detail = match[1]!;
    const firstSegment = detail.split("/")[0] ?? "";
    const cycle = /^\d+$/.test(firstSegment) ? Number.parseInt(firstSegment, 10) : null;
    return { kind: "escalation_confirm", detail, cycle };
  }

  match = BUILD_IMPLEMENT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_implement",
      cycle: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_IMPLEMENT_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_implement",
      cycle: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_CE_TESTS_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_ce_tests",
      cycle: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_HOST_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_host_verify",
      cycle: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_RUNTIME_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_runtime_verify",
      cycle: Number.parseInt(match[1]!, 10),
      fixRound: Number.parseInt(match[2]!, 10),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_EVIDENCE_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_evidence_verify",
      cycle: parseOptionalInt(match[1], 1),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_SPEC_AUDIT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_spec_audit",
      cycle: Number.parseInt(match[1]!, 10),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_SLICE_IMPLEMENT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_implement",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_SLICE_CE_TESTS_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_ce_tests",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_SLICE_HOST_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_host_verify",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_SLICE_RUNTIME_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_runtime_verify",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      fixRound: parseOptionalInt(match[3], 0),
      retryAttempt: parseOptionalInt(match[4]),
    };
  }

  match = BUILD_SLICE_EVIDENCE_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_evidence_verify",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_SLICE_SPEC_AUDIT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_spec_audit",
      sliceId: match[1]!,
      cycle: parseOptionalInt(match[2], 1),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_INTEGRATION_IMPLEMENT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_implement",
      integration: true,
      cycle: parseOptionalInt(match[1], 1),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_INTEGRATION_HOST_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_host_verify",
      integration: true,
      cycle: parseOptionalInt(match[1], 1),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_INTEGRATION_RUNTIME_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_runtime_verify",
      integration: true,
      cycle: parseOptionalInt(match[1], 1),
      fixRound: parseOptionalInt(match[2], 0),
      retryAttempt: parseOptionalInt(match[3]),
    };
  }

  match = BUILD_INTEGRATION_EVIDENCE_VERIFY_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_evidence_verify",
      integration: true,
      cycle: parseOptionalInt(match[1], 1),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = BUILD_INTEGRATION_SPEC_AUDIT_RE.exec(normalized);
  if (match !== null) {
    return {
      kind: "build_spec_audit",
      integration: true,
      cycle: parseOptionalInt(match[1], 1),
      retryAttempt: parseOptionalInt(match[2]),
    };
  }

  match = REPORT_ASSEMBLE_RE.exec(normalized);
  if (match !== null) {
    return { kind: "report_assemble", cycle: Number.parseInt(match[1]!, 10) };
  }

  match = SIGNOFF_RE.exec(normalized);
  if (match !== null) {
    return { kind: "signoff", cycle: Number.parseInt(match[1]!, 10) };
  }

  match = REPORT_DELIVER_RE.exec(normalized);
  if (match !== null) {
    return { kind: "report_deliver", cycle: Number.parseInt(match[1]!, 10) };
  }

  return null;
}

export function findDuplicateStepNames(names: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const duplicates: Array<string> = [];
  for (const name of names) {
    if (seen.has(name)) {
      if (!duplicates.includes(name)) duplicates.push(name);
    } else {
      seen.add(name);
    }
  }
  return duplicates;
}

export function assertUniqueStepSequence(names: ReadonlyArray<string>): void {
  const duplicates = findDuplicateStepNames(names);
  if (duplicates.length > 0) {
    throw new Error(`Duplicate steward step names detected: ${duplicates.join(", ")}`);
  }
}

export interface StewardViewStepInput {
  readonly name: string;
  readonly status?: string | undefined;
  readonly result?: unknown;
}

export interface ReassembledStewardStage {
  readonly stage: StewardViewStage;
  readonly rev: number;
  readonly data: unknown;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly totalChunks: number;
}

export interface StewardStageDiagnostic {
  readonly stage: StewardViewStage;
  readonly rev: number;
  readonly reason: "incomplete_chunks" | "invalid_chunk" | "parse_error";
  readonly diagnostic: string;
}

function tryReassembleRevisionChunks(
  stage: StewardViewStage,
  rev: number,
  chunks: ReadonlyArray<StewardViewChunk>,
):
  | { readonly ok: true; readonly stage: ReassembledStewardStage }
  | { readonly ok: false; readonly diagnostic: StewardStageDiagnostic } {
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const expectedTotal = sorted[0]?.totalChunks ?? 0;
  if (!Number.isInteger(expectedTotal) || expectedTotal < 1 || sorted.length !== expectedTotal) {
    return {
      ok: false,
      diagnostic: {
        stage,
        rev,
        reason: "incomplete_chunks",
        diagnostic: `Expected ${expectedTotal} chunks, got ${sorted.length}.`,
      },
    };
  }

  let joined = "";
  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i]!;
    if (
      chunk.stage !== stage ||
      chunk.rev !== rev ||
      chunk.chunkIndex !== i ||
      chunk.totalChunks !== expectedTotal
    ) {
      return {
        ok: false,
        diagnostic: {
          stage,
          rev,
          reason: "invalid_chunk",
          diagnostic: `Non-contiguous or mismatched chunk at index ${i}.`,
        },
      };
    }
    joined += chunk.slice;
  }

  try {
    const data = JSON.parse(joined) as unknown;
    const sourceThreadIds = [...new Set(sorted.flatMap((c) => c.sourceThreadIds))];
    return {
      ok: true,
      stage: {
        stage,
        rev,
        data,
        sourceThreadIds,
        totalChunks: expectedTotal,
      },
    };
  } catch (cause) {
    return {
      ok: false,
      diagnostic: {
        stage,
        rev,
        reason: "parse_error",
        diagnostic: cause instanceof Error ? cause.message : String(cause),
      },
    };
  }
}

export function reassembleStewardViewStages(steps: ReadonlyArray<StewardViewStepInput>): {
  readonly stages: Readonly<Partial<Record<StewardViewStage, ReassembledStewardStage>>>;
  readonly diagnostics: ReadonlyArray<StewardStageDiagnostic>;
} {
  const byStage = new Map<StewardViewStage, Map<number, Array<StewardViewChunk>>>();
  const invalidRevs = new Set<string>();
  const diagnostics: Array<StewardStageDiagnostic> = [];

  for (const step of steps) {
    const parsed = parseStewardStepName(step.name);
    if (parsed?.kind !== "view_chunk") continue;
    if (step.status !== undefined && step.status !== "completed") {
      continue;
    }

    const revKey = `${parsed.stage}\0${parsed.rev}`;
    const decoded = decodeStewardViewChunkOption(step.result);
    if (Option.isNone(decoded)) {
      invalidRevs.add(revKey);
      diagnostics.push({
        stage: parsed.stage,
        rev: parsed.rev,
        reason: "invalid_chunk",
        diagnostic: `${step.name}:invalid_chunk_payload`,
      });
      continue;
    }

    const chunk = decoded.value;
    if (
      chunk.stage !== parsed.stage ||
      chunk.rev !== parsed.rev ||
      chunk.chunkIndex !== parsed.chunkIndex
    ) {
      invalidRevs.add(revKey);
      diagnostics.push({
        stage: parsed.stage,
        rev: parsed.rev,
        reason: "invalid_chunk",
        diagnostic: `${step.name}:metadata_mismatch`,
      });
      continue;
    }

    let stageMap = byStage.get(parsed.stage);
    if (stageMap === undefined) {
      stageMap = new Map();
      byStage.set(parsed.stage, stageMap);
    }
    const list = stageMap.get(parsed.rev) ?? [];
    list.push(chunk);
    stageMap.set(parsed.rev, list);
  }

  const stages: Partial<Record<StewardViewStage, ReassembledStewardStage>> = {};
  for (const [stage, revMap] of byStage.entries()) {
    const descRevs = [...revMap.keys()].sort((a, b) => b - a);
    for (const rev of descRevs) {
      if (invalidRevs.has(`${stage}\0${rev}`)) continue;
      const chunks = revMap.get(rev)!;
      const attempt = tryReassembleRevisionChunks(stage, rev, chunks);
      if (attempt.ok) {
        stages[stage] = attempt.stage;
        break;
      }
      diagnostics.push(attempt.diagnostic);
    }
  }

  return { stages, diagnostics };
}

export function getActiveReviewersForTier(
  reviewers: ReadonlyArray<StewardReviewerSeat>,
  tier: StewardTier,
): ReadonlyArray<StewardReviewerSeat> {
  if (tier === "small") return [];
  if (tier === "medium") return reviewers.slice(0, 1);
  return reviewers;
}

export function getActiveSeatCountForTier(config: StewardTeamConfig, tier: StewardTier): number {
  return 3 + getActiveReviewersForTier(config.reviewers, tier).length;
}

export function toModelKey(model: ModelSpec | undefined): string {
  if (model === undefined) return "__default__";
  const instanceId = model.instanceId.trim();
  const modelName = model.model.trim();
  if (instanceId === "" && modelName === "") return "__default__";
  return `${instanceId}\0${modelName}`;
}

export function normalizeModelIdentity(model: ModelSpec | undefined): string {
  if (model === undefined) return "__default__";
  const normalized = normalizeStewardModelTail(model.model);
  return normalized === "" ? "__default__" : normalized;
}

function normalizeWriterIdentity(writer: string): string {
  const trimmed = writer.trim();
  if (trimmed === "" || trimmed === "__default__") return "__default__";
  const sep = trimmed.indexOf("\0");
  const modelPart = sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
  const normalized = normalizeStewardModelTail(modelPart);
  return normalized === "" ? "__default__" : normalized;
}

export function isAuditorIndependent(
  auditorModel: ModelSpec | undefined,
  actualWriters: ReadonlyArray<string>,
): {
  readonly independent: boolean;
  readonly auditorKey: string;
} {
  const auditorKey = toModelKey(auditorModel);
  if (actualWriters.includes(auditorKey)) {
    return {
      independent: false,
      auditorKey,
    };
  }
  const auditorIdentity = normalizeModelIdentity(auditorModel);
  const sameNormalizedModel = actualWriters.some(
    (writer) => normalizeWriterIdentity(writer) === auditorIdentity,
  );
  return {
    independent: !sameNormalizedModel,
    auditorKey,
  };
}

export function formatModelDisplayName(rawModel: string): string {
  const trimmed = rawModel.trim();
  if (trimmed === "") return "";
  const segments = trimmed.split(/[\\/]/).filter((part) => part.trim() !== "");
  const tail = segments.at(-1)?.trim();
  return tail && tail !== "" ? tail : trimmed;
}

const REASONING_OPTION_IDS: ReadonlyArray<string> = [
  "effort",
  "reasoningEffort",
  "thought_level",
  "variant",
  "thinking",
  "thinking_level",
  "reasoning_effort",
  "reasoning",
];

function findReasoningOptionValue(model: ModelSpec): string | null {
  for (const id of REASONING_OPTION_IDS) {
    const found = model.options?.find(
      (opt) =>
        opt.id === id &&
        typeof opt.value === "string" &&
        opt.value.trim() !== "" &&
        opt.value.trim() !== DEFAULT_VARIANT_CHOICE_ID,
    );
    if (found !== undefined && typeof found.value === "string") {
      return found.value.trim();
    }
  }
  return null;
}

export function formatModelShortLabel(model: ModelSpec | undefined, fallbackLabel: string): string {
  if (model === undefined) return fallbackLabel;
  const reasoningValue = findReasoningOptionValue(model);
  const effortSuffix = reasoningValue !== null ? ` · ${reasoningValue}` : "";
  const displayName = formatModelDisplayName(model.model);
  return `${displayName}${effortSuffix}`;
}
