import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PRD_DISCUSSION_WORKFLOW_NAME = "prd-discussion";

const MAX_VERBATIM_CHARS = 200;
export const VIEW_CHUNK_MAX_JSON_CHARS = 6_500;
export const WORKFLOW_RESULT_TRUNCATION_CHARS = 8_000;
export const PRD_VERDICT_V1_PREFIX = "PRD_VERDICT_V1:";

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

export const SeatConfig = Schema.Struct({
  role: Schema.String,
  label: Schema.optional(Schema.String),
  duty: Schema.optional(Schema.String),
  readOnly: Schema.optional(Schema.Boolean),
  avatarId: Schema.optional(Schema.String),
  model: Schema.optional(ModelSpec),
});
export type SeatConfig = typeof SeatConfig.Type;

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

export const PrdDiscussionPayload = Schema.Struct({
  requirement: Schema.String,
  project: Schema.String,
  seats: Schema.optional(Schema.Array(SeatConfig)),
  moderator: Schema.optional(SeatConfig),
  maxRounds: Schema.optional(Schema.Number),
  maxExtraRounds: Schema.optional(Schema.Number),
  convergeAt: Schema.optional(Schema.Number),
  agentTimeout: Schema.optional(Schema.String),
  charBudget: Schema.optional(Schema.Number),
  maxElapsedMinutes: Schema.optional(Schema.Number),
  drainSeconds: Schema.optional(Schema.Number),
  crossDomain: Schema.optional(Schema.Boolean),
  rootCause: Schema.optional(Schema.Boolean),
  skipDesign: Schema.optional(Schema.Boolean),
  designGate: Schema.optional(Schema.Boolean),
  maxFixRounds: Schema.optional(Schema.Number),
  maxReviewRounds: Schema.optional(Schema.Number),
});
export type PrdDiscussionPayload = typeof PrdDiscussionPayload.Type;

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
export type VerifiedConvergenceQuote = typeof VerifiedConvergenceQuote.Type;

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
  newIssues: Schema.optional(
    Schema.Array(
      Schema.Struct({
        title: Schema.String,
        description: Schema.String,
        coupled: Schema.Boolean,
      }),
    ),
  ),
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
export type DevilAdvocateAssignment = typeof DevilAdvocateAssignment.Type;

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
  seatModelOverride: Schema.optional(
    Schema.Struct({
      seatId: Schema.String,
      model: ModelSpec,
    }),
  ),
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
  pendingInterjections: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      targetSeat: Schema.NullOr(Schema.String),
      issueId: Schema.NullOr(Schema.String),
      messageId: Schema.NullOr(Schema.String),
    }),
  ),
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
  verdict: Schema.Literal("approved"),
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

export interface VerbatimVerificationResult {
  readonly verified: boolean;
  readonly charLength: number;
  readonly reason?:
    | "empty_verbatim"
    | "exceeds_200_chars"
    | "missing_source_corpus"
    | "not_found_in_source"
    | undefined;
}

function normalizeWhitespaceForMatch(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function verifyVerbatim(
  verbatim: string,
  seatCorpus: string | undefined,
): VerbatimVerificationResult {
  const trimmed = verbatim.trim();
  const charLength = countCodePoints(trimmed);
  if (charLength === 0) {
    return { verified: false, charLength: 0, reason: "empty_verbatim" };
  }
  if (charLength > MAX_VERBATIM_CHARS) {
    return { verified: false, charLength, reason: "exceeds_200_chars" };
  }
  if (seatCorpus === undefined || seatCorpus.trim() === "") {
    return { verified: false, charLength, reason: "missing_source_corpus" };
  }
  const normNeedle = normalizeWhitespaceForMatch(trimmed);
  const normHaystack = normalizeWhitespaceForMatch(seatCorpus);
  if (normNeedle.length === 0 || !normHaystack.includes(normNeedle)) {
    return { verified: false, charLength, reason: "not_found_in_source" };
  }
  return { verified: true, charLength };
}

export function summarizeUnverifiedVerbatims(issues: ReadonlyArray<VerifiedIssue>): ReadonlyArray<{
  readonly issueId: string;
  readonly seatId: string;
  readonly reason: string;
}> {
  const warnings: Array<{
    readonly issueId: string;
    readonly seatId: string;
    readonly reason: string;
  }> = [];
  for (const issue of issues) {
    for (const position of issue.positions) {
      if (!position.verbatimVerified) {
        warnings.push({
          issueId: issue.id,
          seatId: position.seatId,
          reason: position.verbatimFailureReason ?? "unverified",
        });
      }
    }
  }
  return warnings;
}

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

  const fits = (chunkIndex: number, totalChunksPlaceholder: number, slice: string): boolean => {
    const candidate: ViewChunk = {
      stage,
      chunkIndex,
      totalChunks: totalChunksPlaceholder,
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
  return slices.map((slice, chunkIndex): ViewChunk => ({
    stage,
    chunkIndex,
    totalChunks,
    encoding: "json-slice",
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
  const grouped = new Map<
    string,
    Array<{ readonly stepIndex: number; readonly chunk: ViewChunk }>
  >();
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
    list.push({ stepIndex: parsedName.chunkIndex, chunk });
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
      const isParseError = cause instanceof SyntaxError;
      errors[stage] = {
        stage,
        reason: isParseError ? "parse_error" : "incomplete_chunks",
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

export const decodeDiscoveryView = Schema.decodeUnknownOption(DiscoveryViewPayload);
export const decodeProposalsView = Schema.decodeUnknownOption(ProposalsViewPayload);
export const decodeIssuesView = Schema.decodeUnknownOption(IssuesViewPayload);
export const decodeDebateRoundView = Schema.decodeUnknownOption(DebateRoundViewPayload);
export const decodeBudgetCheck = Schema.decodeUnknownOption(BudgetCheck);
export const decodeGateQuestionData = Schema.decodeUnknownOption(GateQuestionData);
export const decodeRunResult = Schema.decodeUnknownOption(RunResult);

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

function validatePrdVerdictV1(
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
    return {
      kind: "invalid_structured",
      code: "schema_mismatch",
    };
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
