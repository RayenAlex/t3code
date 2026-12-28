import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

export type ThreadMeta = { environmentId: EnvironmentId; threadId: ThreadId };

// Kept structurally identical to apps/web/src/custom-dock/host/types.ts, whose readers take theirs.
export type PlanStep = {
  id: string;
  label: string;
  stage: "Done" | "Now" | "Next";
  durationMs: number | null;
  durationAnchorAt: string | null;
  activeElapsedMs: number | null;
  progressPercent: number;
  weight: number;
  estimatedDurationMs: number | null;
};
export type PlanSnapshot = {
  todoStatus: "provided" | "not_provided";
  steps: readonly PlanStep[];
  overallPercent: number;
  referenceEtaMs: number | null;
  proposedPlan: { id: string; status: string; markdown: string } | null;
};
export type ActivitySnapshot = {
  phase: "needs_you" | "error" | "stuck" | "working" | "background" | "done" | "idle";
  changedPaths: readonly string[];
  subagents: readonly unknown[];
  childLinks: readonly ThreadMeta[];
  verification: "passed" | "failed" | "unchecked" | "unknown";
};

export type RunId = OrchestrationV2Run["id"];
export type ContextWindowMetrics = {
  usedTokens: number;
  maxTokens: number | null;
  usedPercentage: number | null;
  remainingTokens: number | null;
  autoCompactThreshold: number | null;
};
export type TokenCounters = {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
};
export type RunTelemetry = {
  runId: RunId;
  status: "pending" | "complete" | "partial" | "unavailable";
  elapsedMs: number;
  queueMs: number | null;
  waitingUserMs: number;
  toolMs: number;
  activeWorkMs: number;
  tokenUsage: TokenCounters | null;
  otherUsage: readonly unknown[];
  isLocalCommandOnly: boolean;
  cacheHitRate: number | null;
  turnAvgOutputTps: number | null;
  activeOutputTps: number | null;
  tpsEstimated?: boolean;
};
export type RunSummary = RunTelemetry & {
  status: "complete";
  completedAt: string;
};
