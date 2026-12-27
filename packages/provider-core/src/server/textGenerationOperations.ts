import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectMemoryEntryId } from "@t3tools/contracts/projectMemory";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type { ProviderTextGeneration, ProjectMemoryExtractedCandidate } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
  buildProjectMemoryExtractionPrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";
import * as Cause from "effect/Cause";
import * as Schedule from "effect/Schedule";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /**
   * A retry after the reply failed `outputSchema`. A runner that decodes JSON from plain text
   * restates that structure; no runner repeats the reply, which may restate what was sent.
   */
  readonly correctsStructure?: boolean | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export type ProjectMemoryTextGenerationFailureCategory =
  | "auth"
  | "quota"
  | "invalid_output"
  | "unsupported"
  | "transient";

export interface ProjectMemoryTextGenerationFailureClassification {
  readonly category: ProjectMemoryTextGenerationFailureCategory;
  readonly retryable: boolean;
}

export const PROJECT_MEMORY_EXTRACTION_MAX_RETRIES = 2;
const PROJECT_MEMORY_EXTRACTION_RETRY_BASE_DELAY_MS = 500;
const PROJECT_MEMORY_EXTRACTION_RETRY_MAX_DELAY_MS = 4_000;

const AUTH_FAILURE_RE =
  /\b(?:401|403|unauthenticated|unauthori[sz]ed|forbidden|auth_required|invalid[_\s-]*api[_\s-]*key)\b|rejected the (?:api key|credentials)|check (?:the provider's )?(?:sign-?in|api key)|sign in with|requires sign-?in|add [A-Z0-9_]*API_KEY/iu;
const QUOTA_FAILURE_RE =
  /\b(?:429|quota|insufficient_quota|usage[_\s-]*limit|rate[_\s-]*limit(?:ing|ed)?|billing|credits?\s+exhausted|usage\s+window\s+exhausted)\b/iu;
const INVALID_OUTPUT_FAILURE_RE =
  /\b(?:invalid structured output|unexpected output format|returned no text|empty output|empty text generation output|reached its output limit|exceeded the output limit|couldn't read|could not read|placeholder title|attempted tool work|requested a tool|wrote files during text generation)\b|must use .* format/iu;
const UNSUPPORTED_FAILURE_RE =
  /\b(?:does not provide application text generation|does not support(?: application)? text generation|cannot investigate|text generation is unavailable|is off\.|is disabled|not enabled|no provider instance registered|no text generation provider is available|does not allow|couldn't find that model or endpoint|rejected model|was cancelled)\b|cannot enforce workspace isolation/iu;

function collectErrorTexts(node: Record<string, unknown>): ReadonlyArray<string> {
  const texts: string[] = [];
  for (const key of ["detail", "message"] as const) {
    const value = node[key];
    if (typeof value === "string" && value.length > 0) {
      texts.push(value);
    }
  }
  return texts;
}

export function classifyProjectMemoryTextGenerationFailure(
  error: unknown,
): ProjectMemoryTextGenerationFailureClassification {
  let root: unknown = Cause.isCause(error) ? Cause.squash(error) : error;
  const seen = new Set<unknown>();
  const nodes: unknown[] = [];

  for (let depth = 0; depth < 16 && root != null && !seen.has(root); depth++) {
    seen.add(root);
    nodes.push(root);
    if (typeof root !== "object") break;
    root = (root as Record<string, unknown>).cause;
  }

  // Inspect the full cause chain for terminal classes before falling back to transient retry.
  for (const node of nodes) {
    if (Schema.isSchemaError(node)) {
      return { category: "invalid_output", retryable: false };
    }
    if (typeof node !== "object" || node === null) continue;
    const record = node as Record<string, unknown>;
    if (record._tag === "SchemaError") {
      return { category: "invalid_output", retryable: false };
    }
    if (
      record.requiresSignIn === true ||
      record.providerErrorName === "ProviderAuthError" ||
      record.statusCode === 401 ||
      record.statusCode === 403 ||
      (record._tag === "AcpRequestError" && record.code === -32000)
    ) {
      return { category: "auth", retryable: false };
    }
    if (record.statusCode === 429) {
      return { category: "quota", retryable: false };
    }
  }

  for (const node of nodes) {
    if (typeof node === "string") {
      if (AUTH_FAILURE_RE.test(node)) return { category: "auth", retryable: false };
      if (QUOTA_FAILURE_RE.test(node)) return { category: "quota", retryable: false };
      if (INVALID_OUTPUT_FAILURE_RE.test(node)) {
        return { category: "invalid_output", retryable: false };
      }
      if (UNSUPPORTED_FAILURE_RE.test(node)) return { category: "unsupported", retryable: false };
      continue;
    }
    if (typeof node !== "object" || node === null) continue;
    for (const text of collectErrorTexts(node as Record<string, unknown>)) {
      if (AUTH_FAILURE_RE.test(text)) return { category: "auth", retryable: false };
      if (QUOTA_FAILURE_RE.test(text)) return { category: "quota", retryable: false };
      if (INVALID_OUTPUT_FAILURE_RE.test(text)) {
        return { category: "invalid_output", retryable: false };
      }
      if (UNSUPPORTED_FAILURE_RE.test(text)) return { category: "unsupported", retryable: false };
    }
  }

  return { category: "transient", retryable: true };
}

export function isRetryableProjectMemoryTextGenerationFailure(error: unknown): boolean {
  return classifyProjectMemoryTextGenerationFailure(error).retryable;
}

/**
 * Marks a reply that failed its `outputSchema`. The marker holds nothing of that reply, so it may
 * stay on the failure, which lets the extraction correct it once.
 */
export class InvalidOutputStructure extends Schema.TaggedError<InvalidOutputStructure>()(
  "InvalidOutputStructure",
  {},
) {}

const isInvalidOutputStructure = Schema.is(InvalidOutputStructure);

/** Whether a failed text generation failed because its reply did not match the output structure. */
export function isInvalidOutputStructureFailure(error: unknown): boolean {
  for (
    let node = error, depth = 0;
    node != null && typeof node === "object" && depth < 16;
    depth++
  ) {
    if (isInvalidOutputStructure(node)) return true;
    node = (node as { readonly cause?: unknown }).cause;
  }
  return false;
}

export function projectMemoryExtractionRetrySchedule() {
  return Schedule.exponential(Duration.millis(PROJECT_MEMORY_EXTRACTION_RETRY_BASE_DELAY_MS)).pipe(
    Schedule.modifyDelay(({ duration, input }) =>
      Effect.succeed(
        // A correction has nothing to back off from.
        isInvalidOutputStructureFailure(input)
          ? Duration.zero
          : Duration.min(duration, Duration.millis(PROJECT_MEMORY_EXTRACTION_RETRY_MAX_DELAY_MS)),
      ),
    ),
  );
}

export const PROJECT_MEMORY_EXTRACTION_MAX_STRUCTURE_CORRECTIONS = 1;

/**
 * Decides, for one extraction, whether a failed send is repeated. Transient failures keep their
 * own budget and a reply with the wrong structure gets one correction wherever it follows, so
 * neither multiplies the other: at most 1 + MAX_RETRIES + MAX_STRUCTURE_CORRECTIONS sends.
 */
export function projectMemoryExtractionRetries() {
  const left = {
    transient: PROJECT_MEMORY_EXTRACTION_MAX_RETRIES,
    corrections: PROJECT_MEMORY_EXTRACTION_MAX_STRUCTURE_CORRECTIONS,
    correctsStructure: false,
  };
  return {
    /** Whether the send being built corrects a reply with the wrong structure. */
    isCorrectingStructure: () => left.correctsStructure,
    /** Whether the failed send is repeated, and what that repeat then corrects. */
    while: (error: unknown): boolean => {
      if (isInvalidOutputStructureFailure(error)) {
        left.correctsStructure = left.corrections > 0;
        if (!left.correctsStructure) return false;
        left.corrections--;
        return true;
      }
      left.correctsStructure = false;
      if (left.transient === 0 || !isRetryableProjectMemoryTextGenerationFailure(error)) {
        return false;
      }
      left.transient--;
      return true;
    },
  };
}

export const normalizeProjectMemoryExtractionOutput = (generated: {
  readonly entries: ReadonlyArray<{
    readonly category: ProjectMemoryExtractedCandidate["category"];
    readonly title: string;
    readonly body: string;
    readonly tags: ReadonlyArray<string>;
    readonly files: ReadonlyArray<{
      readonly relativePath: string;
      readonly line: number | null;
    }>;
    readonly supersedesEntryId: string | null;
  }>;
}): { readonly entries: ReadonlyArray<ProjectMemoryExtractedCandidate> } => ({
  entries: generated.entries.map((entry): ProjectMemoryExtractedCandidate => {
    const trimmedSupersedes = entry.supersedesEntryId?.trim() ?? "";
    return {
      category: entry.category,
      title: entry.title.trim(),
      body: entry.body.trim(),
      tags: entry.tags,
      files: entry.files.map((file) =>
        file.line !== null && Number.isInteger(file.line) && file.line >= 1
          ? { relativePath: file.relativePath, line: file.line }
          : { relativePath: file.relativePath },
      ),
      supersedesEntryId:
        trimmedSupersedes.length > 0 ? ProjectMemoryEntryId.make(trimmedSupersedes) : null,
    };
  }),
});

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
  },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));
  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      ...("declined" in generated && generated.declined ? { declined: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  const extractProjectMemory: ProviderTextGeneration["extractProjectMemory"] = Effect.fn(
    `${name}.extractProjectMemory`,
  )(function* (input) {
    const generated = yield* run({
      operation: "extractProjectMemory",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...(input.correctsStructure ? { correctsStructure: true } : {}),
      ...buildProjectMemoryExtractionPrompt(input),
    });
    return normalizeProjectMemoryExtractionOutput(generated);
  });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
    extractProjectMemory,
  } satisfies ProviderTextGeneration;
}
