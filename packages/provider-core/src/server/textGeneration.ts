import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type {
  BranchNamingOptions,
  ProjectMemoryExtractionRoute,
} from "@t3tools/contracts/settings";
import type { ProjectMemoryCategory, ProjectMemoryEntryId } from "@t3tools/contracts/projectMemory";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** Limits the model's answer, and separately any wait for a provider update. Startup is not counted. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
  /** The model would not title the thread, so `title` is not one. */
  declined?: boolean | undefined;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

export interface ProjectMemoryExtractionFileAnchor {
  readonly relativePath: string;
  readonly line?: number | undefined;
}

export interface ProjectMemoryExtractionNoteInput {
  readonly noteId: string;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly body: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly files?: ReadonlyArray<ProjectMemoryExtractionFileAnchor> | undefined;
}

export interface ProjectMemoryExtractionCheckpointFileInput {
  readonly path: string;
  readonly previousPath?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly kind?: string | undefined;
}

export interface ProjectMemoryExtractionCheckpointSummary {
  readonly totalFiles: number;
  readonly omittedFiles: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
}

export interface ProjectMemoryExtractionExistingEntry {
  readonly id: ProjectMemoryEntryId;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly bodySummary?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
}

export interface ProjectMemoryExtractionConversationHighlight {
  readonly role: "user" | "assistant";
  readonly summary: string;
}

export interface ProjectMemoryExtractionInput {
  cwd: string;
  projectId?: ProjectId | null | undefined;
  projectTitle?: string | undefined;
  explicitNotes: ReadonlyArray<ProjectMemoryExtractionNoteInput>;
  checkpointFiles: ReadonlyArray<ProjectMemoryExtractionCheckpointFileInput>;
  checkpointSummary?: ProjectMemoryExtractionCheckpointSummary | undefined;
  existingEntries?: ReadonlyArray<ProjectMemoryExtractionExistingEntry> | undefined;
  conversationHighlights?: ReadonlyArray<ProjectMemoryExtractionConversationHighlight> | undefined;
  modelSelection: ModelSelection;
  /**
   * Routing only, never part of the prompt: the route the extraction was authorized for. When
   * set, it must still be that route or fail, and never falls through to an instance of the same id.
   */
  expectedRoute?: ProjectMemoryExtractionRoute | undefined;
  /**
   * A retry after the reply failed the output structure. The evidence is unchanged: only a runner
   * that decodes JSON from plain text reads it, to restate that structure.
   */
  readonly correctsStructure?: boolean | undefined;
}

export interface ProjectMemoryExtractedCandidate {
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly body: string;
  readonly tags: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ProjectMemoryExtractionFileAnchor>;
  readonly supersedesEntryId?: ProjectMemoryEntryId | null | undefined;
}

export interface ProjectMemoryExtractionResult {
  readonly entries: ReadonlyArray<ProjectMemoryExtractedCandidate>;
}

export interface ProviderTextGeneration {
  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;

  readonly extractProjectMemory: (
    input: ProjectMemoryExtractionInput,
  ) => Effect.Effect<ProjectMemoryExtractionResult, TextGenerationError>;
}
