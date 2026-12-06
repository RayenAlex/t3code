import type { WorkflowQuestion } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../../../i18n/messages";
import {
  PrdVerdictV1,
  decodePrdVerdictV1,
  encodePrdVerdictV1,
  reassembleViewStagesFromSteps,
  type DecodedVerdictReason,
  type VerdictDecision,
  type VerdictResolution,
  type VerdictValidationErrorCode,
  type ViewStageReassemblyError,
  type WorkflowViewStepInput,
} from "../schemas";

export interface IssueVerdictDraft {
  readonly resolution?: VerdictResolution | undefined;
  readonly adoptedSeat?: string | undefined;
  readonly mergedNote?: string | undefined;
}

export interface VerdictFieldError {
  readonly issueId: string;
  readonly field: "resolution" | "adoptedSeat" | "mergedNote";
  readonly code:
    | "missing_resolution"
    | "missing_adopted_seat"
    | "unknown_adopted_seat"
    | "missing_merged_note";
  readonly message: string;
}

type VerdictValidationResult =
  | {
      readonly valid: true;
      readonly verdict: PrdVerdictV1;
      readonly encodedReason: string;
    }
  | {
      readonly valid: false;
      readonly errors: ReadonlyArray<VerdictFieldError>;
      readonly errorsByIssueId: Readonly<Record<string, VerdictFieldError>>;
      readonly summaryMessage: string;
    };

type DecodedVerdictResult =
  | Exclude<DecodedVerdictReason, { readonly kind: "invalid_structured" }>
  | {
      readonly kind: "invalid_structured";
      readonly code: VerdictValidationErrorCode;
      readonly issueId?: string | undefined;
      readonly seatId?: string | undefined;
      readonly diagnostic?: string | undefined;
      readonly errorMessage: string;
    };

interface GateQuestionContext {
  readonly questionName: string;
  readonly gateEpoch: number | null;
  readonly isCorrectionGate: boolean;
  readonly fixAttempt: number | null;
  readonly title: string;
  readonly choices: ReadonlyArray<string>;
  readonly fixErrorMessage: string | null;
  readonly previousReason: string | null;
  readonly previousVerdict: DecodedVerdictResult | null;
  readonly previousDraftVerdict: PrdVerdictV1 | null;
}

type ReassembledVerdictRecord =
  | {
      readonly gateEpoch: number;
      readonly kind: "structured";
      readonly verdict: PrdVerdictV1;
      readonly choice?: string | undefined;
      readonly sourceThreadIds: ReadonlyArray<string>;
      readonly totalChunks: number;
    }
  | {
      readonly gateEpoch: number;
      readonly kind: "plain_text";
      readonly text: string;
      readonly choice?: string | undefined;
      readonly sourceThreadIds: ReadonlyArray<string>;
      readonly totalChunks: number;
    }
  | {
      readonly gateEpoch: number;
      readonly kind: "invalid_structured";
      readonly code: VerdictValidationErrorCode;
      readonly errorMessage: string;
      readonly choice?: string | undefined;
      readonly sourceThreadIds: ReadonlyArray<string>;
      readonly totalChunks: number;
    };

interface VerdictHistoryResult {
  readonly entries: ReadonlyArray<ReassembledVerdictRecord>;
  readonly latest: ReassembledVerdictRecord | null;
  readonly errors: ReadonlyArray<ViewStageReassemblyError>;
}

const GATE_STEP_RE = /^gate\/(\d+)(?:\/fix\/(\d+))?$/;
const VERDICT_STAGE_RE = /^verdict\/(\d+)$/;
const decodePrdVerdictOption = Schema.decodeUnknownOption(PrdVerdictV1);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function tryParseDraftVerdict(reason: string | null): PrdVerdictV1 | null {
  if (reason === null) return null;
  const decoded = decodePrdVerdictV1(reason);
  if (decoded.kind === "structured") {
    return decoded.verdict;
  }
  const prefix = "PRD_VERDICT_V1:";
  if (!reason.startsWith(prefix)) return null;
  try {
    const parsed = JSON.parse(reason.slice(prefix.length)) as unknown;
    const option = decodePrdVerdictOption(parsed);
    return Option.isSome(option) ? option.value : null;
  } catch {
    return null;
  }
}

export function formatVerdictErrorCode(
  code: VerdictValidationErrorCode | "missing_resolution",
  options?: {
    readonly issueId?: string | undefined;
    readonly seatId?: string | undefined;
  },
): string {
  const issueLabel = options?.issueId ? `#${options.issueId}` : "#?";
  const seatLabel = options?.seatId ?? "";

  switch (code) {
    case "missing_resolution":
      return m(
        msg`Choose a verdict resolution (adopt, merge, or defer) for issue ${{ issueLabel }}.`,
      );
    case "empty_issue_id":
      return m(msg("A verdict decision is missing an issue ID."));
    case "duplicate_issue_id":
      return m(msg`Duplicate verdict decision found for issue ${{ issueLabel }}.`);
    case "missing_adopted_seat":
      return m(msg`Select a seat to adopt for issue ${{ issueLabel }}.`);
    case "unknown_adopted_seat":
      return m(
        msg`Selected seat "${{ seatLabel }}" for issue ${{ issueLabel }} is not in this discussion.`,
      );
    case "missing_merged_note":
      return m(msg`Provide a non-empty merged note for issue ${{ issueLabel }}.`);
    case "missing_open_issue":
      return m(msg`Open disputed issue ${{ issueLabel }} still requires a verdict decision.`);
    case "unexpected_issue_id":
      return m(msg("Verdict contains an issue ID outside the current open issues."));
    case "invalid_json":
      return m(msg("PRD_VERDICT_V1 payload is not valid JSON."));
    case "schema_mismatch":
      return m(msg("PRD_VERDICT_V1 payload does not match the expected schema."));
  }
}

export function validateAndEncodeVerdictDrafts(input: {
  readonly openIssueIds: ReadonlyArray<string>;
  readonly validSeatIds: ReadonlyArray<string>;
  readonly drafts: Readonly<Record<string, IssueVerdictDraft | undefined>>;
  readonly note?: string | undefined;
}): VerdictValidationResult {
  const uniqueIssueIds: Array<string> = [];
  const seenIssueIds = new Set<string>();
  for (const rawId of input.openIssueIds) {
    const trimmed = rawId.trim();
    if (trimmed !== "" && !seenIssueIds.has(trimmed)) {
      seenIssueIds.add(trimmed);
      uniqueIssueIds.push(trimmed);
    }
  }

  const validSeatSet = new Set(
    input.validSeatIds.map((seat) => seat.trim()).filter((seat) => seat.length > 0),
  );
  const errors: Array<VerdictFieldError> = [];
  const decisions: Array<VerdictDecision> = [];

  for (const issueId of uniqueIssueIds) {
    const draft = input.drafts[issueId];
    const resolution = draft?.resolution;
    if (resolution === undefined) {
      errors.push({
        issueId,
        field: "resolution",
        code: "missing_resolution",
        message: formatVerdictErrorCode("missing_resolution", { issueId }),
      });
      continue;
    }

    if (resolution === "adopt_seat") {
      const seat = draft?.adoptedSeat?.trim() ?? "";
      if (seat === "") {
        errors.push({
          issueId,
          field: "adoptedSeat",
          code: "missing_adopted_seat",
          message: formatVerdictErrorCode("missing_adopted_seat", { issueId }),
        });
        continue;
      }
      if (validSeatSet.size > 0 && !validSeatSet.has(seat)) {
        errors.push({
          issueId,
          field: "adoptedSeat",
          code: "unknown_adopted_seat",
          message: formatVerdictErrorCode("unknown_adopted_seat", { issueId, seatId: seat }),
        });
        continue;
      }
      decisions.push({
        issueId,
        resolution: "adopt_seat",
        adoptedSeat: seat,
      });
      continue;
    }

    if (resolution === "merge") {
      const mergedNote = draft?.mergedNote?.trim() ?? "";
      if (mergedNote === "") {
        errors.push({
          issueId,
          field: "mergedNote",
          code: "missing_merged_note",
          message: formatVerdictErrorCode("missing_merged_note", { issueId }),
        });
        continue;
      }
      decisions.push({
        issueId,
        resolution: "merge",
        mergedNote,
      });
      continue;
    }

    decisions.push({
      issueId,
      resolution: "defer",
    });
  }

  if (errors.length > 0) {
    const errorsByIssueId: Record<string, VerdictFieldError> = {};
    for (const err of errors) {
      if (errorsByIssueId[err.issueId] === undefined) {
        errorsByIssueId[err.issueId] = err;
      }
    }
    const count = errors.length;
    const summaryMessage = m(msg`${{ count }} issue decision(s) need attention before submitting.`);
    return {
      valid: false,
      errors,
      errorsByIssueId,
      summaryMessage,
    };
  }

  const trimmedNote = input.note?.trim() ?? "";
  const verdict: PrdVerdictV1 = {
    decisions,
    ...(trimmedNote === "" ? {} : { note: trimmedNote }),
  };

  const encodedReason = encodePrdVerdictV1(verdict, {
    ...(validSeatSet.size > 0 ? { validSeatIds: [...validSeatSet] } : {}),
    requiredIssueIds: uniqueIssueIds,
  });

  return {
    valid: true,
    verdict,
    encodedReason,
  };
}

export function decodeVerdictReason(
  reason: string | undefined,
  options?: {
    readonly validSeatIds?: ReadonlyArray<string>;
    readonly requiredIssueIds?: ReadonlyArray<string>;
  },
): DecodedVerdictResult {
  const decoded = decodePrdVerdictV1(reason, options);
  if (decoded.kind !== "invalid_structured") {
    return decoded;
  }
  return {
    ...decoded,
    errorMessage: formatVerdictErrorCode(decoded.code, {
      issueId: decoded.issueId,
      seatId: decoded.seatId,
    }),
  };
}

export function parseGateQuestionContext(
  question: WorkflowQuestion | null,
  options?: {
    readonly validSeatIds?: ReadonlyArray<string>;
    readonly requiredIssueIds?: ReadonlyArray<string>;
  },
): GateQuestionContext | null {
  if (question === null) return null;

  const match = GATE_STEP_RE.exec(question.name);
  const gateEpoch = match?.[1] !== undefined ? Number(match[1]) : null;
  const fixAttempt = match?.[2] !== undefined ? Number(match[2]) : null;
  const isCorrectionGate = fixAttempt !== null;

  const requestRecord = isRecord(question.request) ? question.request : null;
  const dataRecord = requestRecord && isRecord(requestRecord.data) ? requestRecord.data : null;

  const rawChoices = requestRecord?.choices;
  const choices = Array.isArray(rawChoices)
    ? rawChoices.filter((choice): choice is string => typeof choice === "string" && choice !== "")
    : [];

  const title = readNonEmptyString(requestRecord?.title) ?? question.name;

  const previousReason =
    readNonEmptyString(dataRecord?.previousReason) ??
    readNonEmptyString(dataRecord?.submittedReason) ??
    readNonEmptyString(dataRecord?.lastReason) ??
    readNonEmptyString(requestRecord?.previousReason);

  const previousVerdict =
    previousReason === null
      ? null
      : decodeVerdictReason(previousReason, {
          ...(options?.validSeatIds ? { validSeatIds: options.validSeatIds } : {}),
          ...(options?.requiredIssueIds ? { requiredIssueIds: options.requiredIssueIds } : {}),
        });

  const previousDraftVerdict = tryParseDraftVerdict(previousReason);

  const explicitFixError =
    readNonEmptyString(dataRecord?.error) ??
    readNonEmptyString(dataRecord?.fixError) ??
    readNonEmptyString(dataRecord?.validationError) ??
    readNonEmptyString(dataRecord?.diagnostic) ??
    readNonEmptyString(dataRecord?.reason) ??
    readNonEmptyString(dataRecord?.message) ??
    readNonEmptyString(dataRecord?.body) ??
    readNonEmptyString(requestRecord?.error);

  const fallbackFixError =
    previousVerdict?.kind === "invalid_structured" ? previousVerdict.errorMessage : null;

  return {
    questionName: question.name,
    gateEpoch: gateEpoch !== null && Number.isInteger(gateEpoch) ? gateEpoch : null,
    isCorrectionGate,
    fixAttempt: fixAttempt !== null && Number.isInteger(fixAttempt) ? fixAttempt : null,
    title,
    choices: choices.length > 0 ? choices : ["approved", "debate_more", "rejected"],
    fixErrorMessage: explicitFixError ?? fallbackFixError,
    previousReason,
    previousVerdict,
    previousDraftVerdict,
  };
}

export function reassembleVerdictHistory(
  steps: ReadonlyArray<WorkflowViewStepInput>,
): VerdictHistoryResult {
  const reassembled = reassembleViewStagesFromSteps(steps);
  const entries: Array<ReassembledVerdictRecord> = [];
  const errors: Array<ViewStageReassemblyError> = [];

  for (const [stage, err] of Object.entries(reassembled.errors)) {
    if (VERDICT_STAGE_RE.test(stage)) {
      errors.push(err);
    }
  }

  for (const [stage, stageEntry] of Object.entries(reassembled.stages)) {
    const match = VERDICT_STAGE_RE.exec(stage);
    if (match === null) continue;
    const gateEpoch = Number(match[1]);
    if (!Number.isInteger(gateEpoch)) continue;

    const directVerdict = decodePrdVerdictOption(stageEntry.data);
    if (Option.isSome(directVerdict)) {
      entries.push({
        gateEpoch,
        kind: "structured",
        verdict: directVerdict.value,
        sourceThreadIds: stageEntry.sourceThreadIds,
        totalChunks: stageEntry.totalChunks,
      });
      continue;
    }

    if (isRecord(stageEntry.data)) {
      const choice = readNonEmptyString(stageEntry.data.choice) ?? undefined;
      const nestedVerdict = decodePrdVerdictOption(stageEntry.data.verdict);
      if (Option.isSome(nestedVerdict)) {
        entries.push({
          gateEpoch,
          kind: "structured",
          verdict: nestedVerdict.value,
          ...(choice === undefined ? {} : { choice }),
          sourceThreadIds: stageEntry.sourceThreadIds,
          totalChunks: stageEntry.totalChunks,
        });
        continue;
      }

      const rawText =
        readNonEmptyString(stageEntry.data.reason) ??
        readNonEmptyString(stageEntry.data.plainText) ??
        readNonEmptyString(stageEntry.data.text);
      if (rawText !== null) {
        const decoded = decodeVerdictReason(rawText);
        if (decoded.kind === "structured") {
          entries.push({
            gateEpoch,
            kind: "structured",
            verdict: decoded.verdict,
            ...(choice === undefined ? {} : { choice }),
            sourceThreadIds: stageEntry.sourceThreadIds,
            totalChunks: stageEntry.totalChunks,
          });
          continue;
        }
        if (decoded.kind === "plain_text") {
          entries.push({
            gateEpoch,
            kind: "plain_text",
            text: decoded.text,
            ...(choice === undefined ? {} : { choice }),
            sourceThreadIds: stageEntry.sourceThreadIds,
            totalChunks: stageEntry.totalChunks,
          });
          continue;
        }
        if (decoded.kind === "invalid_structured") {
          entries.push({
            gateEpoch,
            kind: "invalid_structured",
            code: decoded.code,
            errorMessage: decoded.errorMessage,
            ...(choice === undefined ? {} : { choice }),
            sourceThreadIds: stageEntry.sourceThreadIds,
            totalChunks: stageEntry.totalChunks,
          });
          continue;
        }
      }
    }

    if (typeof stageEntry.data === "string") {
      const decoded = decodeVerdictReason(stageEntry.data);
      if (decoded.kind === "structured") {
        entries.push({
          gateEpoch,
          kind: "structured",
          verdict: decoded.verdict,
          sourceThreadIds: stageEntry.sourceThreadIds,
          totalChunks: stageEntry.totalChunks,
        });
        continue;
      }
      if (decoded.kind === "plain_text") {
        entries.push({
          gateEpoch,
          kind: "plain_text",
          text: decoded.text,
          sourceThreadIds: stageEntry.sourceThreadIds,
          totalChunks: stageEntry.totalChunks,
        });
        continue;
      }
    }

    entries.push({
      gateEpoch,
      kind: "invalid_structured",
      code: "schema_mismatch",
      errorMessage: formatVerdictErrorCode("schema_mismatch"),
      sourceThreadIds: stageEntry.sourceThreadIds,
      totalChunks: stageEntry.totalChunks,
    });
  }

  entries.sort((a, b) => a.gateEpoch - b.gateEpoch);

  return {
    entries,
    latest: entries.at(-1) ?? null,
    errors,
  };
}

export function draftsFromVerdict(
  verdict: PrdVerdictV1,
): Readonly<Record<string, IssueVerdictDraft>> {
  const next: Record<string, IssueVerdictDraft> = {};
  for (const decision of verdict.decisions) {
    next[decision.issueId] = {
      resolution: decision.resolution,
      ...(decision.adoptedSeat === undefined ? {} : { adoptedSeat: decision.adoptedSeat }),
      ...(decision.mergedNote === undefined ? {} : { mergedNote: decision.mergedNote }),
    };
  }
  return next;
}
