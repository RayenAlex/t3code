import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";

export const PRD_DISCUSSION_WORKFLOW_NAME = "prd-discussion";
export const VIEW_CHUNK_MAX_JSON_CHARS = 6_500;
export const PRD_VERDICT_V1_PREFIX = "PRD_VERDICT_V1:";

export interface BuiltInRoleMeta {
  readonly id: string;
  readonly avatarId: string;
  readonly color: string;
  readonly readOnly: boolean;
  readonly isModerator?: boolean;
  readonly monogram: string;
  readonly symbolName: string;
}

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRoleMeta> = [
  {
    id: "pm",
    avatarId: "plain-warm-gray",
    color: "#78716c",
    readOnly: false,
    monogram: "PM",
    symbolName: "person.text.rectangle",
  },
  {
    id: "editor",
    avatarId: "glasses-purple",
    color: "#8b5cf6",
    readOnly: true,
    isModerator: true,
    monogram: "MC",
    symbolName: "eyeglasses",
  },
  {
    id: "frontend",
    avatarId: "beret-pink",
    color: "#ec4899",
    readOnly: false,
    monogram: "FE",
    symbolName: "paintbrush",
  },
  {
    id: "backend",
    avatarId: "cap-cobalt",
    color: "#3b82f6",
    readOnly: false,
    monogram: "BE",
    symbolName: "server.rack",
  },
  {
    id: "reviewer",
    avatarId: "magnifier-green",
    color: "#10b981",
    readOnly: true,
    monogram: "RV",
    symbolName: "magnifyingglass",
  },
  {
    id: "ideator",
    avatarId: "bulb-yellow",
    color: "#eab308",
    readOnly: true,
    monogram: "ID",
    symbolName: "lightbulb",
  },
  {
    id: "copywriter",
    avatarId: "bunny-lilac",
    color: "#a855f7",
    readOnly: false,
    monogram: "CW",
    symbolName: "text.quote",
  },
  {
    id: "researcher",
    avatarId: "sprout-teal",
    color: "#06b6d4",
    readOnly: true,
    monogram: "RS",
    symbolName: "leaf",
  },
  {
    id: "auditor",
    avatarId: "bear-graphite",
    color: "#64748b",
    readOnly: true,
    monogram: "AU",
    symbolName: "shield.lefthalf.filled",
  },
];

const BUILT_IN_ROLE_MAP = new Map<string, BuiltInRoleMeta>(
  BUILT_IN_ROLES.map((role) => [role.id, role]),
);

export function getBuiltInRole(roleId: string): BuiltInRoleMeta | undefined {
  return BUILT_IN_ROLE_MAP.get(roleId);
}

export const ModelOptionValue = Schema.Union([Schema.String, Schema.Boolean]);
export type ModelOptionValue = typeof ModelOptionValue.Type;

export const ModelOptionEntry = Schema.Struct({
  id: Schema.String,
  value: ModelOptionValue,
});
export type ModelOptionEntry = typeof ModelOptionEntry.Type;

export const ModelSpec = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(Schema.Array(ModelOptionEntry)),
});
export type ModelSpec = typeof ModelSpec.Type;

export const NormalizedSeat = Schema.Struct({
  seatIndex: Schema.Number,
  seatId: Schema.String,
  role: Schema.String,
  label: Schema.String,
  duty: Schema.String,
  readOnly: Schema.Boolean,
  avatarId: Schema.String,
  model: Schema.optional(ModelSpec),
});
export type NormalizedSeat = typeof NormalizedSeat.Type;

export const CodeAnchor = Schema.Struct({
  path: Schema.String,
  symbol: Schema.optional(Schema.String),
  lines: Schema.optional(Schema.String),
  summary: Schema.String,
});
export type CodeAnchor = typeof CodeAnchor.Type;

export const DiscoveryBrief = Schema.Struct({
  summary: Schema.String,
  background: Schema.String,
  constraints: Schema.Array(Schema.String),
  codeAnchors: Schema.Array(CodeAnchor),
  unknowns: Schema.Array(Schema.String),
  rootCauseAnalysis: Schema.optional(Schema.String),
});
export type DiscoveryBrief = typeof DiscoveryBrief.Type;

export const DiscoveryViewPayload = Schema.Struct({
  requirement: Schema.String,
  project: Schema.String,
  interjectChannel: Schema.String,
  startedAtMs: Schema.Number,
  startedAtIso: Schema.String,
  moderator: NormalizedSeat,
  seats: Schema.Array(NormalizedSeat),
  discovery: DiscoveryBrief,
  threadId: Schema.String,
});
export type DiscoveryViewPayload = typeof DiscoveryViewPayload.Type;

export const ProposalKeyDecision = Schema.Struct({
  topic: Schema.String,
  decision: Schema.String,
  rationale: Schema.String,
});

export const ProposalRiskMitigation = Schema.Struct({
  risk: Schema.String,
  mitigation: Schema.String,
});

export const Proposal = Schema.Struct({
  title: Schema.String,
  stanceSummary: Schema.String,
  architecture: Schema.String,
  keyDecisions: Schema.Array(ProposalKeyDecision),
  risksAndMitigations: Schema.Array(ProposalRiskMitigation),
  openQuestions: Schema.Array(Schema.String),
  crossDomainAnalogy: Schema.optional(Schema.String),
  fullText: Schema.String,
});
export type Proposal = typeof Proposal.Type;

export const ProposalSeatEntry = Schema.Struct({
  seatIndex: Schema.Number,
  seatId: Schema.String,
  role: Schema.String,
  label: Schema.String,
  threadId: Schema.String,
  proposal: Proposal,
});
export type ProposalSeatEntry = typeof ProposalSeatEntry.Type;

export const ProposalsViewPayload = Schema.Struct({
  proposals: Schema.Array(ProposalSeatEntry),
});
export type ProposalsViewPayload = typeof ProposalsViewPayload.Type;

export const VerifiedSeatPosition = Schema.Struct({
  seatId: Schema.String,
  stance: Schema.String,
  verbatim: Schema.String,
  verbatimVerified: Schema.Boolean,
  verbatimCharLength: Schema.Number,
  verbatimFailureReason: Schema.optional(Schema.String),
});
export type VerifiedSeatPosition = typeof VerifiedSeatPosition.Type;

export const VerifiedIssue = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  coupled: Schema.Boolean,
  coupledReason: Schema.optional(Schema.String),
  status: Schema.Literals(["open", "consensus"]),
  positions: Schema.Array(VerifiedSeatPosition),
});
export type VerifiedIssue = typeof VerifiedIssue.Type;

export const VerifiedConvergenceQuote = Schema.Struct({
  seatId: Schema.String,
  quote: Schema.String,
  quoteVerified: Schema.Boolean,
  quoteCharLength: Schema.Number,
  quoteFailureReason: Schema.optional(Schema.String),
});

export const VerifiedIndependentConvergence = Schema.Struct({
  topic: Schema.String,
  summary: Schema.String,
  seatIds: Schema.Array(Schema.String),
  sourceQuotes: Schema.Array(VerifiedConvergenceQuote),
  verified: Schema.Boolean,
  failureReason: Schema.optional(Schema.String),
});
export type VerifiedIndependentConvergence = typeof VerifiedIndependentConvergence.Type;

export const IssuesViewPayload = Schema.Struct({
  issues: Schema.Array(VerifiedIssue),
  consensus: Schema.Array(VerifiedIssue),
  stillOpen: Schema.Array(VerifiedIssue),
  independentConvergence: Schema.Array(VerifiedIndependentConvergence),
  moderatorNote: Schema.NullOr(Schema.String),
  threadId: Schema.String,
});
export type IssuesViewPayload = typeof IssuesViewPayload.Type;

export const RemarkAction = Schema.Literals([
  "rebut",
  "concede",
  "question",
  "evidence",
  "new_issue",
]);
export type RemarkAction = typeof RemarkAction.Type;

export const Remark = Schema.Struct({
  issueId: Schema.String,
  action: RemarkAction,
  stance: Schema.String,
  changedMind: Schema.Boolean,
  previousStance: Schema.optional(Schema.String),
  targetSeatId: Schema.optional(Schema.String),
  targetQuote: Schema.optional(Schema.String),
  argument: Schema.String,
  evidence: Schema.optional(Schema.Array(Schema.String)),
});
export type Remark = typeof Remark.Type;

export const SeatTurn = Schema.Struct({
  round: Schema.Number,
  stanceSummary: Schema.String,
  changedMind: Schema.Boolean,
  devilAdvocateMode: Schema.optional(Schema.Boolean),
  remarks: Schema.Array(Remark),
});
export type SeatTurn = typeof SeatTurn.Type;

export const DebateTurnEntry = Schema.Struct({
  seatIndex: Schema.Number,
  seatId: Schema.String,
  role: Schema.String,
  label: Schema.String,
  threadId: Schema.String,
  modelSwitched: Schema.Boolean,
  turn: SeatTurn,
});
export type DebateTurnEntry = typeof DebateTurnEntry.Type;

export const DevilAdvocateAssignment = Schema.Struct({
  seatIndex: Schema.Number,
  seatId: Schema.String,
  issueIds: Schema.Array(Schema.String),
});

export const DebateMerge = Schema.Struct({
  round: Schema.Number,
  roundSummary: Schema.String,
  anyStanceChanged: Schema.Boolean,
  consensus: Schema.Array(VerifiedIssue),
  stillOpen: Schema.Array(VerifiedIssue),
  independentConvergence: Schema.Array(VerifiedIndependentConvergence),
  moderatorNote: Schema.NullOr(Schema.String),
  threadId: Schema.String,
});
export type DebateMerge = typeof DebateMerge.Type;

export const InterjectionKind = Schema.Literals([
  "free",
  "devil_advocate",
  "cross_domain",
  "root_cause",
]);
export type InterjectionKind = typeof InterjectionKind.Type;

export const InterjectionSignal = Schema.Struct({
  text: Schema.String,
  targetSeat: Schema.optional(Schema.String),
  issueId: Schema.optional(Schema.String),
  kind: Schema.optional(InterjectionKind),
  author: Schema.optional(Schema.String),
  messageId: Schema.optional(Schema.String),
});
export type InterjectionSignal = typeof InterjectionSignal.Type;

export const DebateRoundViewPayload = Schema.Struct({
  round: Schema.Number,
  devilAdvocate: Schema.NullOr(DevilAdvocateAssignment),
  appliedInterjections: Schema.Array(InterjectionSignal),
  turns: Schema.Array(DebateTurnEntry),
  merge: DebateMerge,
});
export type DebateRoundViewPayload = typeof DebateRoundViewPayload.Type;

export const BudgetCheck = Schema.Struct({
  round: Schema.Number,
  startedAtMs: Schema.Number,
  checkedAtMs: Schema.Number,
  elapsedMs: Schema.Number,
  spentChars: Schema.Number,
  charBudget: Schema.Number,
  maxElapsedMinutes: Schema.optional(Schema.Number),
  exceeded: Schema.Boolean,
  reason: Schema.NullOr(Schema.Literals(["char_budget", "elapsed_time", "char_and_time"])),
});
export type BudgetCheck = typeof BudgetCheck.Type;

export const GateQuestionData = Schema.Struct({
  gateEpoch: Schema.Number,
  roundsRun: Schema.Number,
  maxExtraRounds: Schema.Number,
  remainingExtraRounds: Schema.Number,
  stopReason: Schema.String,
  interjectChannel: Schema.String,
  consensusCount: Schema.Number,
  stillOpenCount: Schema.Number,
  stillOpenSummary: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      coupled: Schema.Boolean,
    }),
  ),
  budget: Schema.NullOr(BudgetCheck),
});
export type GateQuestionData = typeof GateQuestionData.Type;

export const RunResult = Schema.Struct({
  version: Schema.Number,
  runId: Schema.String,
  requirement: Schema.String,
  interjectChannel: Schema.String,
  startedAtMs: Schema.Number,
  roundsRun: Schema.Number,
  gateEpoch: Schema.Number,
  verdict: Schema.String,
  verdictReason: Schema.optional(Schema.String),
  stopReason: Schema.String,
  consensusCount: Schema.Number,
  stillOpenCount: Schema.Number,
  spentChars: Schema.Number,
  seatThreads: Schema.Array(
    Schema.Struct({
      seatId: Schema.String,
      role: Schema.String,
      label: Schema.String,
      threadId: Schema.String,
    }),
  ),
  moderatorThreadId: Schema.String,
});
export type RunResult = typeof RunResult.Type;

export const ViewChunk = Schema.Struct({
  stage: Schema.String,
  chunkIndex: Schema.Number,
  totalChunks: Schema.Number,
  encoding: Schema.Literal("json-slice"),
  slice: Schema.String,
  sourceThreadIds: Schema.Array(Schema.String),
});
export type ViewChunk = typeof ViewChunk.Type;

const decodeViewChunkOption = Schema.decodeUnknownOption(ViewChunk);
export const decodeDiscoveryView = Schema.decodeUnknownOption(DiscoveryViewPayload);
export const decodeProposalsView = Schema.decodeUnknownOption(ProposalsViewPayload);
export const decodeIssuesView = Schema.decodeUnknownOption(IssuesViewPayload);
export const decodeDebateRoundView = Schema.decodeUnknownOption(DebateRoundViewPayload);
export const decodeBudgetCheck = Schema.decodeUnknownOption(BudgetCheck);
export const decodeGateQuestionData = Schema.decodeUnknownOption(GateQuestionData);
export const decodeRunResult = Schema.decodeUnknownOption(RunResult);

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function safeSliceEnd(text: string, proposedEnd: number): number {
  if (proposedEnd <= 0 || proposedEnd >= text.length) {
    return Math.min(text.length, Math.max(0, proposedEnd));
  }
  return isHighSurrogate(text.charCodeAt(proposedEnd - 1)) ? proposedEnd - 1 : proposedEnd;
}

export function chunkJsonForView(
  stage: string,
  data: unknown,
  sourceThreadIds: ReadonlyArray<string>,
  maxJsonChars: number = VIEW_CHUNK_MAX_JSON_CHARS,
): ReadonlyArray<ViewChunk> {
  if (maxJsonChars < 512) {
    throw new Error(`maxJsonChars must be >= 512, got ${maxJsonChars}.`);
  }
  const rawJson = JSON.stringify(data) ?? "null";
  const uniqueThreadIds = [...new Set(sourceThreadIds.filter((id) => id.length > 0))];
  const fits = (chunkIndex: number, totalPlaceholder: number, slice: string): boolean => {
    const candidate: ViewChunk = {
      stage,
      chunkIndex,
      totalChunks: totalPlaceholder,
      encoding: "json-slice",
      slice,
      sourceThreadIds: uniqueThreadIds,
    };
    return JSON.stringify(candidate).length <= maxJsonChars;
  };
  if (rawJson.length === 0) {
    return [
      {
        stage,
        chunkIndex: 0,
        totalChunks: 1,
        encoding: "json-slice",
        slice: "",
        sourceThreadIds: uniqueThreadIds,
      },
    ];
  }
  const slices: Array<string> = [];
  let cursor = 0;
  const totalPlaceholder = 999_999;
  while (cursor < rawJson.length) {
    const chunkIndex = slices.length;
    const remaining = rawJson.length - cursor;
    if (fits(chunkIndex, totalPlaceholder, rawJson.slice(cursor))) {
      slices.push(rawJson.slice(cursor));
      cursor = rawJson.length;
      break;
    }
    let low = 1;
    let high = Math.min(remaining, maxJsonChars);
    let best = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const end = safeSliceEnd(rawJson, cursor + mid);
      const len = end - cursor;
      if (len <= 0) {
        low = mid + 1;
        continue;
      }
      if (fits(chunkIndex, totalPlaceholder, rawJson.slice(cursor, end))) {
        best = len;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best <= 0) {
      throw new Error(
        `Unable to fit even a single character of stage "${stage}" into ${maxJsonChars} JSON chars.`,
      );
    }
    slices.push(rawJson.slice(cursor, cursor + best));
    cursor += best;
  }
  const totalChunks = slices.length;
  return slices.map((slice, chunkIndex) => ({
    stage,
    chunkIndex,
    totalChunks,
    encoding: "json-slice" as const,
    slice,
    sourceThreadIds: uniqueThreadIds,
  }));
}

export function reassembleViewChunks<T = unknown>(chunks: ReadonlyArray<ViewChunk>): T {
  if (chunks.length === 0) {
    throw new Error("Cannot reassemble empty view chunks.");
  }
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const first = sorted[0];
  if (first === undefined) {
    throw new Error("Cannot reassemble empty view chunks.");
  }
  const expectedStage = first.stage;
  const expectedTotal = first.totalChunks;
  if (!Number.isInteger(expectedTotal) || expectedTotal < 1 || expectedTotal !== sorted.length) {
    throw new Error(
      `View chunks for stage "${expectedStage}" incomplete: expected ${expectedTotal}, got ${sorted.length}.`,
    );
  }
  let joined = "";
  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i]!;
    if (chunk.stage !== expectedStage) {
      throw new Error(`Mismatched chunk stage: expected "${expectedStage}", got "${chunk.stage}".`);
    }
    if (chunk.encoding !== "json-slice") {
      throw new Error(`Unsupported view chunk encoding: ${String(chunk.encoding)}.`);
    }
    if (chunk.chunkIndex !== i || chunk.totalChunks !== expectedTotal) {
      throw new Error(
        `Non-contiguous chunk index for stage "${expectedStage}": expected ${i}/${expectedTotal}, got ${chunk.chunkIndex}/${chunk.totalChunks}.`,
      );
    }
    joined += chunk.slice;
  }
  return JSON.parse(joined) as T;
}

const VIEW_CHUNK_STEP_RE = /^view\/(.+)\/chunk\/(\d+)$/;

export function parseViewChunkStepName(stepName: string): {
  readonly stage: string;
  readonly chunkIndex: number;
} | null {
  const match = VIEW_CHUNK_STEP_RE.exec(stepName);
  if (match === null) return null;
  const stage = match[1];
  const indexRaw = match[2];
  if (stage === undefined || indexRaw === undefined) return null;
  const chunkIndex = Number(indexRaw);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) return null;
  return { stage, chunkIndex };
}

export interface WorkflowViewStepInput {
  readonly name: string;
  readonly status?: string;
  readonly result: unknown;
}

export interface ReassembledViewStage {
  readonly stage: string;
  readonly data: unknown;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly totalChunks: number;
}

export interface ViewStageReassemblyError {
  readonly stage: string;
  readonly reason: "invalid_chunk" | "incomplete_chunks" | "parse_error";
  readonly diagnostic: string;
}

export function reassembleViewStagesFromSteps(steps: ReadonlyArray<WorkflowViewStepInput>): {
  readonly stages: Readonly<Record<string, ReassembledViewStage>>;
  readonly errors: Readonly<Record<string, ViewStageReassemblyError>>;
} {
  const grouped = new Map<string, Array<{ readonly chunk: ViewChunk }>>();
  const invalidStages = new Map<string, ViewStageReassemblyError>();

  for (const step of steps) {
    const parsedName = parseViewChunkStepName(step.name);
    if (parsedName === null) continue;
    if (step.status !== undefined && step.status !== "completed") {
      continue;
    }
    const decoded = decodeViewChunkOption(step.result);
    if (Option.isNone(decoded)) {
      invalidStages.set(parsedName.stage, {
        stage: parsedName.stage,
        reason: "invalid_chunk",
        diagnostic: `${step.name}:invalid_view_chunk`,
      });
      continue;
    }
    const chunk = decoded.value;
    if (chunk.stage !== parsedName.stage || chunk.chunkIndex !== parsedName.chunkIndex) {
      invalidStages.set(parsedName.stage, {
        stage: parsedName.stage,
        reason: "invalid_chunk",
        diagnostic: `${step.name}:metadata_mismatch:${chunk.stage}#${chunk.chunkIndex}`,
      });
      continue;
    }
    const list = grouped.get(parsedName.stage) ?? [];
    list.push({ chunk });
    grouped.set(parsedName.stage, list);
  }

  const stages: Record<string, ReassembledViewStage> = {};
  const errors: Record<string, ViewStageReassemblyError> = {};

  for (const [stage, error] of invalidStages.entries()) {
    errors[stage] = error;
  }

  for (const [stage, entries] of grouped.entries()) {
    if (errors[stage] !== undefined) continue;
    const chunks = entries.map((entry) => entry.chunk);
    let data: unknown;
    try {
      data = reassembleViewChunks(chunks);
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      errors[stage] = {
        stage,
        reason: cause instanceof SyntaxError ? "parse_error" : "incomplete_chunks",
        diagnostic,
      };
      continue;
    }
    const sourceThreadIds = [...new Set(chunks.flatMap((chunk) => chunk.sourceThreadIds))];
    stages[stage] = {
      stage,
      data,
      sourceThreadIds,
      totalChunks: chunks[0]!.totalChunks,
    };
  }

  return { stages, errors };
}

export function decodeReassembledStage<A>(
  stageEntry: ReassembledViewStage | undefined,
  decode: (input: unknown) => Option.Option<A>,
): A | null {
  if (stageEntry === undefined) return null;
  const decoded = decode(stageEntry.data);
  return Option.isSome(decoded) ? decoded.value : null;
}

export const VerdictResolution = Schema.Literals(["adopt_seat", "merge", "defer"]);
export type VerdictResolution = typeof VerdictResolution.Type;

export const VerdictDecision = Schema.Struct({
  issueId: Schema.String,
  resolution: VerdictResolution,
  adoptedSeat: Schema.optional(Schema.String),
  mergedNote: Schema.optional(Schema.String),
});
export type VerdictDecision = typeof VerdictDecision.Type;

export const PrdVerdictV1 = Schema.Struct({
  decisions: Schema.Array(VerdictDecision),
  note: Schema.optional(Schema.String),
});
export type PrdVerdictV1 = typeof PrdVerdictV1.Type;

const decodePrdVerdictV1Option = Schema.decodeUnknownOption(PrdVerdictV1);

export type VerdictValidationErrorCode =
  | "empty_issue_id"
  | "duplicate_issue_id"
  | "missing_adopted_seat"
  | "unknown_adopted_seat"
  | "missing_merged_note"
  | "missing_open_issue"
  | "unexpected_issue_id"
  | "invalid_json"
  | "schema_mismatch";

export interface VerdictValidationFailure {
  readonly code: VerdictValidationErrorCode;
  readonly issueId?: string | undefined;
  readonly seatId?: string | undefined;
  readonly diagnostic?: string | undefined;
}

export function validatePrdVerdictV1(
  verdict: PrdVerdictV1,
  options?: {
    readonly validSeatIds?: ReadonlyArray<string>;
    readonly requiredIssueIds?: ReadonlyArray<string>;
  },
): VerdictValidationFailure | null {
  const seenIssueIds = new Set<string>();
  const validSeatSet = options?.validSeatIds ? new Set(options.validSeatIds) : null;

  for (const decision of verdict.decisions) {
    const issueId = decision.issueId.trim();
    if (issueId === "") {
      return { code: "empty_issue_id" };
    }
    if (seenIssueIds.has(issueId)) {
      return { code: "duplicate_issue_id", issueId };
    }
    seenIssueIds.add(issueId);

    if (decision.resolution === "adopt_seat") {
      const seat = decision.adoptedSeat?.trim() ?? "";
      if (seat === "") {
        return { code: "missing_adopted_seat", issueId };
      }
      if (validSeatSet !== null && !validSeatSet.has(seat)) {
        return { code: "unknown_adopted_seat", issueId, seatId: seat };
      }
    } else if (decision.resolution === "merge") {
      const note = decision.mergedNote?.trim() ?? "";
      if (note === "") {
        return { code: "missing_merged_note", issueId };
      }
    }
  }

  if (options?.requiredIssueIds !== undefined) {
    for (const requiredId of options.requiredIssueIds) {
      if (!seenIssueIds.has(requiredId)) {
        return { code: "missing_open_issue", issueId: requiredId };
      }
    }
    if (seenIssueIds.size !== new Set(options.requiredIssueIds).size) {
      return { code: "unexpected_issue_id" };
    }
  }

  return null;
}

export function encodePrdVerdictV1(
  verdict: PrdVerdictV1,
  options?: {
    readonly validSeatIds?: ReadonlyArray<string>;
    readonly requiredIssueIds?: ReadonlyArray<string>;
  },
): string {
  const failure = validatePrdVerdictV1(verdict, options);
  if (failure !== null) {
    throw new Error(
      `Invalid PRD_VERDICT_V1 payload: ${failure.code}${failure.issueId ? ` (${failure.issueId})` : ""}`,
    );
  }
  return `${PRD_VERDICT_V1_PREFIX}${JSON.stringify(verdict)}`;
}

export type DecodedVerdictReason =
  | { readonly kind: "empty" }
  | { readonly kind: "plain_text"; readonly text: string }
  | { readonly kind: "structured"; readonly verdict: PrdVerdictV1 }
  | {
      readonly kind: "invalid_structured";
      readonly code: VerdictValidationErrorCode;
      readonly issueId?: string | undefined;
      readonly seatId?: string | undefined;
      readonly diagnostic?: string | undefined;
    };

export function decodePrdVerdictV1(
  reason: string | undefined,
  options?: {
    readonly validSeatIds?: ReadonlyArray<string>;
    readonly requiredIssueIds?: ReadonlyArray<string>;
  },
): DecodedVerdictReason {
  if (reason === undefined || reason.trim() === "") {
    return { kind: "empty" };
  }
  const trimmed = reason.trim();
  if (!trimmed.startsWith(PRD_VERDICT_V1_PREFIX)) {
    return { kind: "plain_text", text: trimmed };
  }
  const rawJson = trimmed.slice(PRD_VERDICT_V1_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (cause) {
    return {
      kind: "invalid_structured",
      code: "invalid_json",
      diagnostic: cause instanceof Error ? cause.message : String(cause),
    };
  }
  const decoded = decodePrdVerdictV1Option(parsed);
  if (Option.isNone(decoded)) {
    return { kind: "invalid_structured", code: "schema_mismatch" };
  }
  const failure = validatePrdVerdictV1(decoded.value, options);
  if (failure !== null) {
    return {
      kind: "invalid_structured",
      code: failure.code,
      ...(failure.issueId === undefined ? {} : { issueId: failure.issueId }),
      ...(failure.seatId === undefined ? {} : { seatId: failure.seatId }),
    };
  }
  return { kind: "structured", verdict: decoded.value };
}

export type IssueFilterMode = "all" | "disputed" | "consensus" | "pending";
export type ParticipantActivityStatus = "waiting" | "running" | "spoken" | "failed";

export interface DiscussionParticipant {
  readonly seatId: string;
  readonly seatIndex: number;
  readonly role: string;
  readonly label: string;
  readonly duty: string;
  readonly readOnly: boolean;
  readonly avatarId: string;
  readonly color: string;
  readonly isModerator: boolean;
  readonly model?: ModelSpec | undefined;
  readonly latestThreadId: string | null;
  readonly modelSwitched: boolean;
  readonly status: ParticipantActivityStatus;
  readonly latestRound: number | null;
  readonly latestSummary: string | null;
}

export interface DebateStreamMessage {
  readonly domId: string;
  readonly round: number;
  readonly seatId: string;
  readonly role: string;
  readonly label: string;
  readonly modelLabel: string;
  readonly avatarId: string;
  readonly color: string;
  readonly isModerator: boolean;
  readonly modelSwitched: boolean;
  readonly threadId: string | null;
  readonly action: "proposal" | RemarkAction;
  readonly stance: string;
  readonly issueId: string | null;
  readonly changedMind: boolean;
  readonly previousStance?: string | undefined;
  readonly devilAdvocate: boolean;
  readonly targetSeatId?: string | undefined;
  readonly targetQuote?: string | undefined;
  readonly body: string;
  readonly extraSections: ReadonlyArray<{
    readonly kind: "full_proposal" | "cross_domain_analogy";
    readonly text: string;
  }>;
  readonly evidence: ReadonlyArray<string>;
  readonly verbatimUnverified: boolean;
  readonly verbatimFailureReason?: string | undefined;
}

export interface ParsedPrdDiscussionRun {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly discovery: DiscoveryViewPayload | null;
  readonly proposals: ProposalsViewPayload | null;
  readonly issuesView: IssuesViewPayload | null;
  readonly debateRounds: ReadonlyArray<DebateRoundViewPayload>;
  readonly budgets: ReadonlyArray<BudgetCheck>;
  readonly currentIssues: ReadonlyArray<VerifiedIssue>;
  readonly consensusIssues: ReadonlyArray<VerifiedIssue>;
  readonly stillOpenIssues: ReadonlyArray<VerifiedIssue>;
  readonly independentConvergence: ReadonlyArray<VerifiedIndependentConvergence>;
  readonly stageErrors: ReadonlyArray<ViewStageReassemblyError>;
  readonly gateQuestion: WorkflowQuestion | null;
  readonly gateData: GateQuestionData | null;
  readonly recordedVerdict: PrdVerdictV1 | null;
  readonly runResult: RunResult | null;
  readonly currentRound: number;
  readonly participants: ReadonlyArray<DiscussionParticipant>;
  readonly debateSeats: ReadonlyArray<DiscussionParticipant>;
  readonly streamMessages: ReadonlyArray<DebateStreamMessage>;
}

export interface PrdChallengePreset {
  readonly kind: Exclude<InterjectionKind, "free">;
  readonly prompt: string;
}

export const PRD_CHALLENGE_PRESETS: ReadonlyArray<PrdChallengePreset> = [
  {
    kind: "devil_advocate",
    prompt:
      "先假设你当前认为最合理的方案是错误的。站在最强反对者的角度，寻找能够推翻它的证据、反例和边界情况。然后重新评估方案，看看有没有更好的解法。",
  },
  {
    kind: "cross_domain",
    prompt: "其他领域里有没有类似的方案，用跨领域的方式全面思考，找到最优解。",
  },
  {
    kind: "root_cause",
    prompt: "先分析我真正想解决的底层需求，判断我有没有把症状误认为原因。",
  },
];

export function formatModelLabel(model: ModelSpec | undefined, fallback: string): string {
  if (model === undefined) return fallback;
  const activeFlags = (model.options ?? [])
    .filter(
      (entry) => entry.value === true || (typeof entry.value === "string" && entry.value !== ""),
    )
    .map((entry) => (typeof entry.value === "boolean" ? entry.id : `${entry.id}:${entry.value}`));
  return activeFlags.length > 0 ? `${model.model} (${activeFlags.join(", ")})` : model.model;
}

export function classifyStancePolarity(stance: string): "support" | "oppose" | "neutral" {
  const normalized = stance.toLowerCase();
  if (
    normalized.includes("反对") ||
    normalized.includes("质疑") ||
    normalized.includes("反驳") ||
    normalized.includes("否决") ||
    normalized.includes("oppose") ||
    normalized.includes("reject") ||
    normalized.includes("rebut")
  ) {
    return "oppose";
  }
  if (
    normalized.includes("支持") ||
    normalized.includes("同意") ||
    normalized.includes("赞成") ||
    normalized.includes("建议") ||
    normalized.includes("采纳") ||
    normalized.includes("support") ||
    normalized.includes("agree") ||
    normalized.includes("concede")
  ) {
    return "support";
  }
  return "neutral";
}

function resolveSeatStepStatus(
  steps: ReadonlyArray<WorkflowStep>,
  seatIndex: number,
  isModerator: boolean,
  hasSpoken: boolean,
): ParticipantActivityStatus {
  const matching = steps.filter((step) => {
    if (isModerator) {
      return (
        step.name === "discovery" ||
        step.name === "issues" ||
        /^debate\/\d+\/merge$/.test(step.name)
      );
    }
    return (
      step.name === `proposal/${seatIndex}` ||
      new RegExp(`^debate/\\d+/seat/${seatIndex}$`).test(step.name)
    );
  });
  const latest = matching.at(-1);
  if (latest?.status === "running") return "running";
  if (latest?.status === "failed") return "failed";
  if (hasSpoken || latest?.status === "completed") return "spoken";
  return "waiting";
}

function resolveParticipantThreadFromSteps(
  steps: ReadonlyArray<WorkflowStep>,
  seatIndex: number,
  isModerator: boolean,
): string | null {
  const matching = steps.filter((step) => {
    if (step.threadId === null) return false;
    if (isModerator) {
      return (
        step.name === "discovery" ||
        step.name === "issues" ||
        /^debate\/\d+\/merge$/.test(step.name)
      );
    }
    return (
      step.name === `proposal/${seatIndex}` ||
      new RegExp(`^debate/\\d+/seat/${seatIndex}$`).test(step.name)
    );
  });
  return matching.at(-1)?.threadId ?? null;
}

function buildFallbackSeats(
  proposals: ProposalsViewPayload | null,
  debateRounds: ReadonlyArray<DebateRoundViewPayload>,
): ReadonlyArray<NormalizedSeat> {
  const bySeatId = new Map<string, NormalizedSeat>();
  for (const entry of proposals?.proposals ?? []) {
    if (!bySeatId.has(entry.seatId)) {
      const builtIn = getBuiltInRole(entry.role);
      bySeatId.set(entry.seatId, {
        seatIndex: entry.seatIndex,
        seatId: entry.seatId,
        role: entry.role,
        label: entry.label,
        duty: "",
        readOnly: builtIn?.readOnly ?? true,
        avatarId: builtIn?.avatarId ?? entry.role,
      });
    }
  }
  for (const round of debateRounds) {
    for (const turn of round.turns) {
      if (!bySeatId.has(turn.seatId)) {
        const builtIn = getBuiltInRole(turn.role);
        bySeatId.set(turn.seatId, {
          seatIndex: turn.seatIndex,
          seatId: turn.seatId,
          role: turn.role,
          label: turn.label,
          duty: "",
          readOnly: builtIn?.readOnly ?? true,
          avatarId: builtIn?.avatarId ?? turn.role,
        });
      }
    }
  }
  return [...bySeatId.values()].sort((a, b) => a.seatIndex - b.seatIndex);
}

function extractRecordedVerdict(
  stages: Readonly<Record<string, ReassembledViewStage>>,
): PrdVerdictV1 | null {
  let latestEpoch = -1;
  let latestVerdict: PrdVerdictV1 | null = null;
  for (const [stageName, stageEntry] of Object.entries(stages)) {
    const match = /^verdict\/(\d+)$/.exec(stageName);
    if (match === null) continue;
    const epoch = Number(match[1]);
    const decoded = decodePrdVerdictV1Option(stageEntry.data);
    if (Option.isSome(decoded) && epoch >= latestEpoch) {
      latestEpoch = epoch;
      latestVerdict = decoded.value;
    }
  }
  return latestVerdict;
}

const DEBATE_STAGE_RE = /^debate\/(\d+)$/;

export function parsePrdDiscussionRun(input: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly defaultModelLabel?: string;
}): ParsedPrdDiscussionRun {
  const activeRun = input.detail?.run ?? input.run;
  const steps = input.detail?.steps ?? [];
  const reassembled = reassembleViewStagesFromSteps(steps);
  const fallbackModel = input.defaultModelLabel ?? "Default model";

  const discovery = decodeReassembledStage(reassembled.stages.discovery, decodeDiscoveryView);
  const proposals = decodeReassembledStage(reassembled.stages.proposals, decodeProposalsView);
  const issuesView = decodeReassembledStage(reassembled.stages.issues, decodeIssuesView);

  const debateRoundEntries: Array<{
    readonly round: number;
    readonly payload: DebateRoundViewPayload;
  }> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    const match = DEBATE_STAGE_RE.exec(stageName);
    if (match === null) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeDebateRoundView);
    if (decoded !== null) {
      debateRoundEntries.push({ round: decoded.round, payload: decoded });
    }
  }
  debateRoundEntries.sort((a, b) => a.round - b.round);
  const debateRounds = debateRoundEntries.map((entry) => entry.payload);

  const budgets: Array<BudgetCheck> = [];
  for (const step of steps) {
    if (!/^debate\/\d+\/budget$/.test(step.name) || step.status !== "completed") continue;
    const decoded = decodeBudgetCheck(step.result);
    if (Option.isSome(decoded)) {
      budgets.push(decoded.value);
    }
  }
  budgets.sort((a, b) => a.round - b.round);

  const latestRound = debateRounds.at(-1) ?? null;
  const consensusIssues = latestRound?.merge.consensus ?? issuesView?.consensus ?? [];
  const stillOpenIssues = latestRound?.merge.stillOpen ?? issuesView?.stillOpen ?? [];
  const currentIssues =
    latestRound !== null ? [...stillOpenIssues, ...consensusIssues] : (issuesView?.issues ?? []);
  const independentConvergence =
    latestRound?.merge.independentConvergence ?? issuesView?.independentConvergence ?? [];

  const allQuestions = [...(input.openQuestions ?? []), ...(input.detail?.questions ?? [])];
  const gateQuestion =
    allQuestions.find(
      (question) => question.runId === activeRun.runId && question.name.startsWith("gate/"),
    ) ??
    allQuestions.find((question) => question.runId === activeRun.runId) ??
    null;

  const gateData = (() => {
    if (
      gateQuestion === null ||
      typeof gateQuestion.request !== "object" ||
      gateQuestion.request === null
    ) {
      return null;
    }
    const dataField = (gateQuestion.request as { readonly data?: unknown }).data;
    const decoded = decodeGateQuestionData(dataField);
    return Option.isSome(decoded) ? decoded.value : null;
  })();

  const runResultOption = decodeRunResult(activeRun.result);
  const runResult = Option.isSome(runResultOption) ? runResultOption.value : null;

  const seats = discovery?.seats ?? buildFallbackSeats(proposals, debateRounds);
  const participants: Array<DiscussionParticipant> = [];

  const modSeat: NormalizedSeat = discovery?.moderator ?? {
    seatIndex: -1,
    seatId: "moderator",
    role: "editor",
    label: "editor",
    duty: "",
    readOnly: true,
    avatarId: "glasses-purple",
  };
  const modRoleMeta = getBuiltInRole(modSeat.role);
  const modLatestThreadId =
    latestRound?.merge.threadId ??
    issuesView?.threadId ??
    discovery?.threadId ??
    runResult?.moderatorThreadId ??
    resolveParticipantThreadFromSteps(steps, -1, true);
  const modSpoken = latestRound !== null || issuesView !== null || discovery !== null;
  participants.push({
    seatId: modSeat.seatId,
    seatIndex: modSeat.seatIndex,
    role: modSeat.role,
    label: modSeat.label,
    duty: modSeat.duty,
    readOnly: modSeat.readOnly,
    avatarId: modSeat.avatarId || modRoleMeta?.avatarId || "glasses-purple",
    color: modRoleMeta?.color ?? "#8b5cf6",
    isModerator: true,
    model: modSeat.model,
    latestThreadId: modLatestThreadId,
    modelSwitched: false,
    status: resolveSeatStepStatus(steps, modSeat.seatIndex, true, modSpoken),
    latestRound: latestRound?.round ?? (issuesView !== null ? 0 : null),
    latestSummary:
      latestRound?.merge.roundSummary ??
      issuesView?.moderatorNote ??
      discovery?.discovery.summary ??
      null,
  });

  for (const seat of seats) {
    const roleMeta = getBuiltInRole(seat.role);
    const seatTurns = debateRounds.flatMap((round) =>
      round.turns.filter((turn) => turn.seatId === seat.seatId),
    );
    const latestTurn = seatTurns.at(-1) ?? null;
    const seatProposal = proposals?.proposals.find((p) => p.seatId === seat.seatId) ?? null;
    const resultThread =
      runResult?.seatThreads.find((t) => t.seatId === seat.seatId)?.threadId ?? null;
    const latestThreadId =
      latestTurn?.threadId ??
      seatProposal?.threadId ??
      resultThread ??
      resolveParticipantThreadFromSteps(steps, seat.seatIndex, false);
    const hasSpoken = latestTurn !== null || seatProposal !== null;

    participants.push({
      seatId: seat.seatId,
      seatIndex: seat.seatIndex,
      role: seat.role,
      label: seat.label,
      duty: seat.duty,
      readOnly: seat.readOnly,
      avatarId: seat.avatarId || roleMeta?.avatarId || seat.role,
      color: roleMeta?.color ?? "#64748b",
      isModerator: false,
      model: seat.model,
      latestThreadId,
      modelSwitched: latestTurn?.modelSwitched ?? false,
      status: resolveSeatStepStatus(steps, seat.seatIndex, false, hasSpoken),
      latestRound: latestTurn?.turn.round ?? (seatProposal !== null ? 0 : null),
      latestSummary: latestTurn?.turn.stanceSummary ?? seatProposal?.proposal.stanceSummary ?? null,
    });
  }

  const participantBySeatId = new Map(participants.map((p) => [p.seatId, p]));
  const verbatimByKey = new Map<string, VerifiedSeatPosition>();
  for (const issue of currentIssues) {
    for (const pos of issue.positions) {
      verbatimByKey.set(`${issue.id}\0${pos.seatId}`, pos);
    }
  }

  const streamMessages: Array<DebateStreamMessage> = [];
  for (const entry of proposals?.proposals ?? []) {
    const participant = participantBySeatId.get(entry.seatId);
    const roleMeta = getBuiltInRole(entry.role);
    const extraSections: Array<{
      readonly kind: "full_proposal" | "cross_domain_analogy";
      readonly text: string;
    }> = [];
    if (
      entry.proposal.fullText.trim() !== "" &&
      entry.proposal.fullText.trim() !== entry.proposal.architecture.trim()
    ) {
      extraSections.push({ kind: "full_proposal", text: entry.proposal.fullText });
    }
    if (entry.proposal.crossDomainAnalogy) {
      extraSections.push({ kind: "cross_domain_analogy", text: entry.proposal.crossDomainAnalogy });
    }
    streamMessages.push({
      domId: `prd-msg-proposal-${entry.seatId}`,
      round: 0,
      seatId: entry.seatId,
      role: entry.role,
      label: participant?.label ?? entry.label,
      modelLabel: formatModelLabel(participant?.model, fallbackModel),
      avatarId: participant?.avatarId ?? roleMeta?.avatarId ?? entry.role,
      color: participant?.color ?? roleMeta?.color ?? "#64748b",
      isModerator: false,
      modelSwitched: false,
      threadId: entry.threadId,
      action: "proposal",
      stance: entry.proposal.stanceSummary || entry.proposal.title,
      issueId: null,
      changedMind: false,
      devilAdvocate: false,
      body: entry.proposal.architecture || entry.proposal.fullText || entry.proposal.stanceSummary,
      extraSections,
      evidence: [],
      verbatimUnverified: false,
    });
  }

  for (const roundPayload of debateRounds) {
    for (const turnEntry of roundPayload.turns) {
      const participant = participantBySeatId.get(turnEntry.seatId);
      const roleMeta = getBuiltInRole(turnEntry.role);
      const modelLabel = formatModelLabel(participant?.model, fallbackModel);
      const avatarId = participant?.avatarId ?? roleMeta?.avatarId ?? turnEntry.role;
      const color = participant?.color ?? roleMeta?.color ?? "#64748b";
      const remarks = turnEntry.turn.remarks;

      if (remarks.length === 0) {
        streamMessages.push({
          domId: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-summary`,
          round: roundPayload.round,
          seatId: turnEntry.seatId,
          role: turnEntry.role,
          label: participant?.label ?? turnEntry.label,
          modelLabel,
          avatarId,
          color,
          isModerator: false,
          modelSwitched: turnEntry.modelSwitched,
          threadId: turnEntry.threadId,
          action: "evidence",
          stance: turnEntry.turn.stanceSummary,
          issueId: null,
          changedMind: turnEntry.turn.changedMind,
          devilAdvocate:
            Boolean(turnEntry.turn.devilAdvocateMode) ||
            roundPayload.devilAdvocate?.seatId === turnEntry.seatId,
          body: turnEntry.turn.stanceSummary,
          extraSections: [],
          evidence: [],
          verbatimUnverified: false,
        });
        continue;
      }

      remarks.forEach((remark, remarkIndex) => {
        const verbatimInfo = verbatimByKey.get(`${remark.issueId}\0${turnEntry.seatId}`);
        const isDevilForRemark =
          Boolean(turnEntry.turn.devilAdvocateMode) ||
          (roundPayload.devilAdvocate?.seatId === turnEntry.seatId &&
            (roundPayload.devilAdvocate.issueIds.length === 0 ||
              roundPayload.devilAdvocate.issueIds.includes(remark.issueId)));
        streamMessages.push({
          domId: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-${remarkIndex}`,
          round: roundPayload.round,
          seatId: turnEntry.seatId,
          role: turnEntry.role,
          label: participant?.label ?? turnEntry.label,
          modelLabel,
          avatarId,
          color,
          isModerator: false,
          modelSwitched: turnEntry.modelSwitched && remarkIndex === 0,
          threadId: turnEntry.threadId,
          action: remark.action,
          stance: remark.stance,
          issueId: remark.issueId,
          changedMind: remark.changedMind,
          previousStance: remark.previousStance,
          devilAdvocate: isDevilForRemark,
          targetSeatId: remark.targetSeatId,
          targetQuote: remark.targetQuote,
          body: remark.argument,
          extraSections: [],
          evidence: remark.evidence ?? [],
          verbatimUnverified: verbatimInfo !== undefined && !verbatimInfo.verbatimVerified,
          verbatimFailureReason: verbatimInfo?.verbatimFailureReason,
        });
      });
    }
  }

  return {
    environmentId: input.environmentId,
    run: activeRun,
    detail: input.detail,
    discovery,
    proposals,
    issuesView,
    debateRounds,
    budgets,
    currentIssues,
    consensusIssues,
    stillOpenIssues,
    independentConvergence,
    stageErrors: Object.values(reassembled.errors),
    gateQuestion,
    gateData,
    recordedVerdict: extractRecordedVerdict(reassembled.stages),
    runResult,
    currentRound: latestRound?.round ?? 0,
    participants,
    debateSeats: participants.filter((p) => !p.isModerator),
    streamMessages,
  };
}

export function countPrdIssues(
  issues: ReadonlyArray<VerifiedIssue>,
  isAtGate: boolean,
): Readonly<Record<IssueFilterMode, number>> {
  const disputed = issues.filter((issue) => issue.status === "open").length;
  const consensus = issues.filter((issue) => issue.status === "consensus").length;
  return {
    all: issues.length,
    disputed,
    consensus,
    pending: isAtGate ? disputed : 0,
  };
}

export function filterPrdIssues(
  issues: ReadonlyArray<VerifiedIssue>,
  mode: IssueFilterMode,
  isAtGate: boolean,
): ReadonlyArray<VerifiedIssue> {
  if (mode === "disputed") return issues.filter((issue) => issue.status === "open");
  if (mode === "consensus") return issues.filter((issue) => issue.status === "consensus");
  if (mode === "pending") return isAtGate ? issues.filter((issue) => issue.status === "open") : [];
  return issues;
}

export function filterPrdStreamMessages(
  messages: ReadonlyArray<DebateStreamMessage>,
  filter: {
    readonly selectedIssueId: string | null;
    readonly onlyChangedMind: boolean;
  },
): ReadonlyArray<DebateStreamMessage> {
  return messages.filter((message) => {
    if (filter.selectedIssueId !== null && message.issueId !== filter.selectedIssueId) {
      return false;
    }
    if (filter.onlyChangedMind && !message.changedMind) {
      return false;
    }
    return true;
  });
}

export function findQuoteTargetMessage(
  allMessages: ReadonlyArray<DebateStreamMessage>,
  currentIndex: number,
  targetSeatId: string | undefined,
  issueId: string | null,
): DebateStreamMessage | null {
  if (!targetSeatId) return null;
  if (issueId !== null) {
    for (let i = currentIndex - 1; i >= 0; i--) {
      const candidate = allMessages[i];
      if (
        candidate !== undefined &&
        candidate.seatId === targetSeatId &&
        candidate.issueId === issueId
      ) {
        return candidate;
      }
    }
  }
  for (let i = currentIndex - 1; i >= 0; i--) {
    const candidate = allMessages[i];
    if (candidate !== undefined && candidate.seatId === targetSeatId) {
      return candidate;
    }
  }
  return null;
}

export interface WorkflowSignalCommandInput {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: string;
    readonly messageId: string;
    readonly value: InterjectionSignal;
  };
}

export type WorkflowSignalCommand = AtomCommand<WorkflowSignalCommandInput, unknown, unknown> & {
  readonly permissionAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
};

/**
 * Conditional capability adapter for P2A-2 `workflows.signal`.
 * Returns the live AtomCommand once P2A-2 exposes `signalWorkflowRun` / `workflowsSignal`
 * on `serverEnvironment`, or `null` when running against pre-P2A-2 contracts.
 */
export function resolveWorkflowSignalCommand(serverEnv: object): WorkflowSignalCommand | null {
  const record = serverEnv as Readonly<Record<string, unknown>>;
  const candidate = record.signalWorkflowRun ?? record.workflowsSignal;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "run" in candidate &&
    typeof (candidate as { readonly run?: unknown }).run === "function"
  ) {
    return candidate as WorkflowSignalCommand;
  }
  return null;
}

let interjectionCounter = 0;

export function generateInterjectionMessageId(): string {
  interjectionCounter += 1;
  return `interject-${Date.now()}-${interjectionCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

export function buildInterjectionSignalPayload(input: {
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly targetSeat: string | null;
  readonly issueId: string | null;
  readonly kind: InterjectionKind;
}): WorkflowSignalCommandInput["input"] {
  const value: InterjectionSignal = {
    text: input.text.trim(),
    kind: input.kind,
    messageId: input.messageId,
    ...(input.targetSeat ? { targetSeat: input.targetSeat } : {}),
    ...(input.issueId ? { issueId: input.issueId } : {}),
  };
  return {
    runId: input.runId,
    messageId: input.messageId,
    value,
  };
}
