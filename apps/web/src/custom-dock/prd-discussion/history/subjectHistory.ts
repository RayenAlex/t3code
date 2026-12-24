import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowRunSubject,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import { mSource as m, msg } from "gt-react";

import {
  PRD_DISCUSSION_WORKFLOW_NAME,
  decodePrdVerdictV1,
  decodeRunResult,
  type PrdDiscussionPayload,
  type SeatConfig,
} from "../schemas";

export type SubjectHistoryStatusFilter =
  | "all"
  | "active"
  | "needs_you"
  | "completed"
  | "failed"
  | WorkflowRunStatus;

export interface SubjectVerdictSummary {
  readonly kind:
    | "approved"
    | "structured_verdict"
    | "rejected"
    | "in_progress"
    | "paused"
    | "cancelled"
    | "unknown";
  readonly headline: string;
  readonly detail: string | null;
  readonly consensusCount: number | null;
  readonly stillOpenCount: number | null;
  readonly decisionCounts: {
    readonly adopt: number;
    readonly merge: number;
    readonly defer: number;
  } | null;
  readonly stopReason: string | null;
}

export interface SubjectRunEntry {
  readonly run: WorkflowRun;
  readonly sequenceNumber: number;
  readonly isInitial: boolean;
  readonly isReopen: boolean;
  readonly reopenIndex: number;
  readonly version: number;
  readonly status: WorkflowRunStatus;
  readonly hasOpenQuestion: boolean;
  readonly openQuestionCount: number;
  readonly roundsRun: number | null;
  readonly verdictSummary: SubjectVerdictSummary;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly endedAtMs: number | null;
}

export interface SubjectHistoryChain {
  readonly subjectKey: string;
  readonly hasServerSubject: boolean;
  readonly isDegradedSingle: boolean;
  readonly subject: WorkflowRunSubject | null;
  readonly effectiveSubject: WorkflowRunSubject;
  readonly title: string;
  readonly project: string | null;
  readonly runs: ReadonlyArray<SubjectRunEntry>;
  readonly latestRun: SubjectRunEntry;
  readonly latestStatus: WorkflowRunStatus;
  readonly hasOpenQuestion: boolean;
  readonly totalRuns: number;
  readonly reopenCount: number;
  readonly totalRounds: number;
  readonly latestVerdictSummary: SubjectVerdictSummary;
  readonly latestUpdatedAt: string;
  readonly latestUpdatedAtMs: number;
}

export interface SubjectHistoryFilter {
  readonly query?: string | undefined;
  readonly status?: SubjectHistoryStatusFilter | undefined;
}

export interface AdjacentSubjectRuns {
  readonly chain: SubjectHistoryChain;
  readonly currentRun: SubjectRunEntry;
  readonly previousRun: SubjectRunEntry | null;
  readonly nextRun: SubjectRunEntry | null;
}

export interface ReopenDiscussionInputOptions {
  readonly runId?: string | undefined;
  readonly project?: string | undefined;
  readonly extraContext?: string | undefined;
}

export interface ReopenWorkflowStartParams {
  readonly environmentId: EnvironmentId;
  readonly seats?: ReadonlyArray<SeatConfig> | undefined;
  readonly moderator?: SeatConfig | undefined;
  readonly project?: string | undefined;
  readonly maxRounds?: number | undefined;
  readonly maxExtraRounds?: number | undefined;
  readonly convergeAt?: number | undefined;
  readonly charBudget?: number | undefined;
  readonly maxElapsedMinutes?: number | undefined;
  readonly agentTimeout?: string | undefined;
  readonly drainSeconds?: number | undefined;
  readonly crossDomain?: boolean | undefined;
  readonly rootCause?: boolean | undefined;
  readonly skipDesign?: boolean | undefined;
  readonly designGate?: boolean | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface ReopenDiscussionContext {
  readonly subjectKey: string;
  readonly subject: WorkflowRunSubject;
  readonly title: string;
  readonly brief: string;
  readonly requirement: string;
  readonly project: string;
  readonly previousRunId: string;
  readonly previousVersion: number;
  readonly previousStatus: WorkflowRunStatus;
  readonly previousSummary: string;
  readonly reopenAttempt: number;
  readonly buildWorkflowStartInput: (params: ReopenWorkflowStartParams) => {
    readonly environmentId: EnvironmentId;
    readonly workflow: string;
    readonly input: PrdDiscussionPayload;
    readonly idempotencyKey: string;
    readonly version: number;
    readonly subject: WorkflowRunSubject;
  };
}

const PRD_TITLE_PREFIX_RE = /^(?:PRD\s*(?:讨论|Discussion)\s*[:：]\s*)+/i;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripPrdTitlePrefix(value: string): string {
  return normalizeWhitespace(value.replace(PRD_TITLE_PREFIX_RE, ""));
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(record: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readNumberField(record: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractProjectFromSubject(subject: WorkflowRunSubject | undefined): string | null {
  if (subject === undefined) return null;
  if (isRecord(subject.address)) {
    const project = readStringField(subject.address, "project");
    if (project !== null) return project;
  }
  const key = subject.key.trim();
  const sepIndex = key.indexOf("::");
  if (sepIndex > 0) {
    const prefix = key.slice(0, sepIndex).trim();
    if (prefix.startsWith("/") || prefix.includes(":\\") || prefix.includes("/")) {
      return prefix;
    }
  }
  return null;
}

function extractRequirementFromRunResult(result: WorkflowRun["result"]): string | null {
  const decoded = decodeRunResult(result);
  if (Option.isSome(decoded)) {
    const requirement = normalizeWhitespace(decoded.value.requirement);
    return requirement !== "" ? requirement : null;
  }
  if (isRecord(result)) {
    const raw = readStringField(result, "requirement");
    return raw !== null ? normalizeWhitespace(raw) : null;
  }
  return null;
}

function resolveRunDisplayTitle(run: WorkflowRun): string {
  const subjectTitle = run.subject ? normalizeWhitespace(run.subject.title) : "";
  if (subjectTitle !== "") return subjectTitle;

  const strippedRunTitle = stripPrdTitlePrefix(run.title);
  if (strippedRunTitle !== "") return strippedRunTitle;

  const requirement = extractRequirementFromRunResult(run.result);
  if (requirement !== null) {
    const firstLine = requirement.split("\n")[0]?.trim() ?? requirement;
    return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  }

  return run.runId;
}

function resolveSubjectIdentity(run: WorkflowRun): {
  readonly groupKey: string;
  readonly hasServerSubject: boolean;
  readonly effectiveSubject: WorkflowRunSubject;
  readonly title: string;
  readonly project: string | null;
} {
  const title = resolveRunDisplayTitle(run);
  const project = extractProjectFromSubject(run.subject);

  if (run.subject !== undefined) {
    const kind = normalizeWhitespace(run.subject.kind) || PRD_DISCUSSION_WORKFLOW_NAME;
    const rawKey = normalizeWhitespace(run.subject.key);
    if (rawKey !== "") {
      return {
        groupKey: `subject:${kind}::${rawKey}`,
        hasServerSubject: true,
        effectiveSubject: run.subject,
        title,
        project,
      };
    }
    const rawTitle = normalizeWhitespace(run.subject.title);
    if (rawTitle !== "") {
      return {
        groupKey: `subject:${kind}::title:${rawTitle.toLowerCase()}`,
        hasServerSubject: true,
        effectiveSubject: {
          ...run.subject,
          kind,
          key: project ? `${project}::${rawTitle}` : rawTitle,
        },
        title,
        project,
      };
    }
  }

  const fallbackKey = project ? `${project}::${title}` : title;
  return {
    groupKey: `unlinked:${run.runId}`,
    hasServerSubject: false,
    effectiveSubject: {
      kind: PRD_DISCUSSION_WORKFLOW_NAME,
      key: fallbackKey,
      address: project ? { project, title } : { title },
      title,
      url: null,
    },
    title,
    project,
  };
}

function countStructuredDecisions(verdict: {
  readonly decisions: ReadonlyArray<{ readonly resolution: "adopt_seat" | "merge" | "defer" }>;
}) {
  let adopt = 0;
  let merge = 0;
  let defer = 0;
  for (const decision of verdict.decisions) {
    if (decision.resolution === "adopt_seat") adopt += 1;
    else if (decision.resolution === "merge") merge += 1;
    else defer += 1;
  }
  return { adopt, merge, defer };
}

function summarizeVerdictReason(
  verdictReason: string | undefined,
  consensusCount: number | null,
  stillOpenCount: number | null,
  stopReason: string | null,
): SubjectVerdictSummary {
  if (verdictReason !== undefined && verdictReason.trim() !== "") {
    const decoded = decodePrdVerdictV1(verdictReason);
    if (decoded.kind === "structured") {
      const counts = countStructuredDecisions(decoded.verdict);
      const total = counts.adopt + counts.merge + counts.defer;
      const note = decoded.verdict.note?.trim() ?? "";
      return {
        kind: "structured_verdict",
        headline: m(msg`Structured verdict (${{ total }} issues)`),
        detail: note !== "" ? note : stopReason,
        consensusCount,
        stillOpenCount,
        decisionCounts: counts,
        stopReason,
      };
    }
    if (decoded.kind === "plain_text") {
      return {
        kind: "approved",
        headline: m(msg("Approved")),
        detail: decoded.text,
        consensusCount,
        stillOpenCount,
        decisionCounts: null,
        stopReason,
      };
    }
  }

  return {
    kind: "approved",
    headline: m(msg("Approved")),
    detail: stopReason,
    consensusCount,
    stillOpenCount,
    decisionCounts: null,
    stopReason,
  };
}

function extractRoundsAndVerdict(run: WorkflowRun): {
  readonly roundsRun: number | null;
  readonly verdictSummary: SubjectVerdictSummary;
} {
  const decodedResult = decodeRunResult(run.result);
  if (Option.isSome(decodedResult)) {
    const result = decodedResult.value;
    return {
      roundsRun: result.roundsRun,
      verdictSummary: summarizeVerdictReason(
        result.verdictReason,
        result.consensusCount,
        result.stillOpenCount,
        result.stopReason,
      ),
    };
  }

  if (isRecord(run.result)) {
    const roundsRun = readNumberField(run.result, "roundsRun");
    const consensusCount = readNumberField(run.result, "consensusCount");
    const stillOpenCount = readNumberField(run.result, "stillOpenCount");
    const stopReason = readStringField(run.result, "stopReason");
    const verdict = readStringField(run.result, "verdict");
    const verdictReason = readStringField(run.result, "verdictReason") ?? undefined;

    if (verdict === "rejected") {
      return {
        roundsRun,
        verdictSummary: {
          kind: "rejected",
          headline: m(msg("Rejected")),
          detail: verdictReason ?? run.detail ?? stopReason,
          consensusCount,
          stillOpenCount,
          decisionCounts: null,
          stopReason,
        },
      };
    }

    if (verdict === "approved") {
      return {
        roundsRun,
        verdictSummary: summarizeVerdictReason(
          verdictReason,
          consensusCount,
          stillOpenCount,
          stopReason,
        ),
      };
    }

    if (roundsRun !== null || stopReason !== null) {
      return {
        roundsRun,
        verdictSummary: {
          kind: run.status === "completed" ? "approved" : "in_progress",
          headline: run.detail ?? stopReason ?? run.status,
          detail: run.detail,
          consensusCount,
          stillOpenCount,
          decisionCounts: null,
          stopReason,
        },
      };
    }
  }

  if (run.status === "cancelled") {
    return {
      roundsRun: null,
      verdictSummary: {
        kind: "cancelled",
        headline: m(msg("Cancelled")),
        detail: run.detail,
        consensusCount: null,
        stillOpenCount: null,
        decisionCounts: null,
        stopReason: null,
      },
    };
  }

  if (run.status === "paused") {
    return {
      roundsRun: null,
      verdictSummary: {
        kind: "paused",
        headline: m(msg("Paused")),
        detail: run.detail,
        consensusCount: null,
        stillOpenCount: null,
        decisionCounts: null,
        stopReason: null,
      },
    };
  }

  if (run.status === "stopped") {
    const detailLower = (run.detail ?? "").toLowerCase();
    const isRejected = detailLower.includes("reject") || detailLower.includes("否决");
    return {
      roundsRun: null,
      verdictSummary: {
        kind: isRejected ? "rejected" : "unknown",
        headline: isRejected ? m(msg("Rejected")) : (run.detail ?? m(msg("Stopped"))),
        detail: run.detail,
        consensusCount: null,
        stillOpenCount: null,
        decisionCounts: null,
        stopReason: null,
      },
    };
  }

  if (run.status === "running" || run.status === "waiting") {
    return {
      roundsRun: null,
      verdictSummary: {
        kind: "in_progress",
        headline:
          run.detail ??
          (run.status === "waiting" ? m(msg("Waiting for verdict")) : m(msg("Running"))),
        detail: run.detail,
        consensusCount: null,
        stillOpenCount: null,
        decisionCounts: null,
        stopReason: null,
      },
    };
  }

  return {
    roundsRun: null,
    verdictSummary: {
      kind: run.status === "completed" ? "approved" : "unknown",
      headline: run.detail ?? (run.status === "completed" ? m(msg("Completed")) : run.status),
      detail: run.detail,
      consensusCount: null,
      stillOpenCount: null,
      decisionCounts: null,
      stopReason: null,
    },
  };
}

function createReopenIdempotencyKey(previousRunId: string, attempt: number): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `prd-reopen-${previousRunId}-${attempt}-${hex}`;
  }
  return `prd-reopen-${previousRunId}-${attempt}-${Date.now()}`;
}

function compareRunsChronologically(left: WorkflowRun, right: WorkflowRun): number {
  const startDiff = parseTimestampMs(left.startedAt) - parseTimestampMs(right.startedAt);
  if (startDiff !== 0) return startDiff;
  const updateDiff = parseTimestampMs(left.updatedAt) - parseTimestampMs(right.updatedAt);
  if (updateDiff !== 0) return updateDiff;
  return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
}

export function buildSubjectHistoryChains(
  runs: ReadonlyArray<WorkflowRun>,
  options?: {
    readonly openQuestions?: ReadonlyArray<WorkflowQuestion> | undefined;
  },
): ReadonlyArray<SubjectHistoryChain> {
  const questionCountByRunId = new Map<string, number>();
  for (const question of options?.openQuestions ?? []) {
    questionCountByRunId.set(question.runId, (questionCountByRunId.get(question.runId) ?? 0) + 1);
  }

  const grouped = new Map<
    string,
    {
      readonly subjectKey: string;
      readonly hasServerSubject: boolean;
      readonly items: Array<{
        readonly run: WorkflowRun;
        readonly identity: ReturnType<typeof resolveSubjectIdentity>;
      }>;
    }
  >();

  for (const run of runs) {
    if (run.workflow !== PRD_DISCUSSION_WORKFLOW_NAME) continue;
    const identity = resolveSubjectIdentity(run);
    const existing = grouped.get(identity.groupKey);
    if (existing !== undefined) {
      existing.items.push({ run, identity });
    } else {
      grouped.set(identity.groupKey, {
        subjectKey: identity.groupKey,
        hasServerSubject: identity.hasServerSubject,
        items: [{ run, identity }],
      });
    }
  }

  const chains: Array<SubjectHistoryChain> = [];

  for (const group of grouped.values()) {
    const sortedItems = [...group.items].sort((left, right) =>
      compareRunsChronologically(left.run, right.run),
    );
    const entries: Array<SubjectRunEntry> = sortedItems.map((item, index) => {
      const sequenceNumber = index + 1;
      const openQuestionCount = questionCountByRunId.get(item.run.runId) ?? 0;
      const { roundsRun, verdictSummary } = extractRoundsAndVerdict(item.run);
      return {
        run: item.run,
        sequenceNumber,
        isInitial: sequenceNumber === 1,
        isReopen: sequenceNumber > 1,
        reopenIndex: index,
        version: item.run.version,
        status: item.run.status,
        hasOpenQuestion: openQuestionCount > 0,
        openQuestionCount,
        roundsRun,
        verdictSummary,
        startedAtMs: parseTimestampMs(item.run.startedAt),
        updatedAtMs: parseTimestampMs(item.run.updatedAt),
        endedAtMs: item.run.endedAt ? parseTimestampMs(item.run.endedAt) : null,
      };
    });

    const latestEntry = entries.at(-1);
    if (latestEntry === undefined) continue;

    const latestIdentity = sortedItems.at(-1)!.identity;
    let latestServerSubject: WorkflowRunSubject | null = null;
    let resolvedProject: string | null = null;
    for (let index = sortedItems.length - 1; index >= 0; index -= 1) {
      const item = sortedItems[index]!;
      if (latestServerSubject === null && item.run.subject !== undefined) {
        latestServerSubject = item.run.subject;
      }
      if (resolvedProject === null && item.identity.project !== null) {
        resolvedProject = item.identity.project;
      }
    }

    let totalRounds = 0;
    for (const entry of entries) {
      if (entry.roundsRun !== null) {
        totalRounds += entry.roundsRun;
      }
    }

    const latestUpdatedAtMs = entries.reduce(
      (max, entry) => Math.max(max, entry.updatedAtMs, entry.startedAtMs),
      0,
    );
    const latestUpdatedEntry = entries.reduce((best, entry) =>
      entry.updatedAtMs >= best.updatedAtMs ? entry : best,
    );

    chains.push({
      subjectKey: group.subjectKey,
      hasServerSubject: group.hasServerSubject,
      isDegradedSingle: !group.hasServerSubject,
      subject: latestServerSubject,
      effectiveSubject: latestIdentity.effectiveSubject,
      title: latestIdentity.title,
      project: resolvedProject,
      runs: entries,
      latestRun: latestEntry,
      latestStatus: latestEntry.status,
      hasOpenQuestion: entries.some((entry) => entry.hasOpenQuestion),
      totalRuns: entries.length,
      reopenCount: Math.max(0, entries.length - 1),
      totalRounds,
      latestVerdictSummary: latestEntry.verdictSummary,
      latestUpdatedAt: latestUpdatedEntry.run.updatedAt,
      latestUpdatedAtMs,
    });
  }

  chains.sort((left, right) => {
    const timeDiff = right.latestUpdatedAtMs - left.latestUpdatedAtMs;
    if (timeDiff !== 0) return timeDiff;
    const startDiff = right.latestRun.startedAtMs - left.latestRun.startedAtMs;
    if (startDiff !== 0) return startDiff;
    return left.subjectKey < right.subjectKey ? -1 : left.subjectKey > right.subjectKey ? 1 : 0;
  });

  return chains;
}

function matchesStatusFilter(
  chain: SubjectHistoryChain,
  status: SubjectHistoryStatusFilter | undefined,
): boolean {
  if (status === undefined || status === "all") return true;
  if (status === "active") {
    return (
      chain.latestStatus === "running" ||
      chain.latestStatus === "waiting" ||
      chain.latestStatus === "paused"
    );
  }
  if (status === "needs_you") {
    return (
      chain.hasOpenQuestion || chain.latestStatus === "waiting" || chain.latestStatus === "paused"
    );
  }
  if (status === "completed") {
    return chain.latestStatus === "completed";
  }
  if (status === "failed") {
    return chain.latestStatus === "stopped" || chain.latestStatus === "cancelled";
  }
  return chain.latestStatus === status;
}

export function filterSubjectHistoryChains(
  chains: ReadonlyArray<SubjectHistoryChain>,
  filter: SubjectHistoryFilter,
): ReadonlyArray<SubjectHistoryChain> {
  const query = normalizeWhitespace(filter.query ?? "").toLowerCase();
  return chains.filter((chain) => {
    if (!matchesStatusFilter(chain, filter.status)) {
      return false;
    }
    if (query === "") return true;
    if (chain.title.toLowerCase().includes(query)) return true;
    if (chain.subjectKey.toLowerCase().includes(query)) return true;
    if (chain.project !== null && chain.project.toLowerCase().includes(query)) return true;
    if (chain.latestVerdictSummary.headline.toLowerCase().includes(query)) return true;
    if (
      chain.latestVerdictSummary.detail !== null &&
      chain.latestVerdictSummary.detail.toLowerCase().includes(query)
    ) {
      return true;
    }
    return chain.runs.some(
      (entry) =>
        entry.run.runId.toLowerCase().includes(query) ||
        entry.run.title.toLowerCase().includes(query) ||
        (entry.run.detail ?? "").toLowerCase().includes(query) ||
        entry.verdictSummary.headline.toLowerCase().includes(query) ||
        (entry.verdictSummary.detail ?? "").toLowerCase().includes(query),
    );
  });
}

export function findAdjacentSubjectRuns(
  chains: ReadonlyArray<SubjectHistoryChain>,
  runId: string | null | undefined,
): AdjacentSubjectRuns | null {
  if (!runId) return null;
  for (const chain of chains) {
    const index = chain.runs.findIndex((entry) => entry.run.runId === runId);
    if (index === -1) continue;
    return {
      chain,
      currentRun: chain.runs[index]!,
      previousRun: index > 0 ? chain.runs[index - 1]! : null,
      nextRun: index + 1 < chain.runs.length ? chain.runs[index + 1]! : null,
    };
  }
  return null;
}

function formatPreviousSummaryLine(entry: SubjectRunEntry): string {
  const parts: Array<string> = [
    `Run ${entry.run.runId} (v${entry.version}, #${entry.sequenceNumber}, ${entry.status})`,
  ];
  if (entry.roundsRun !== null) {
    parts.push(`${entry.roundsRun} rounds`);
  }
  const summary = entry.verdictSummary;
  if (summary.decisionCounts !== null) {
    parts.push(
      `adopt:${summary.decisionCounts.adopt} merge:${summary.decisionCounts.merge} defer:${summary.decisionCounts.defer}`,
    );
  } else if (summary.headline) {
    parts.push(summary.headline);
  }
  if (summary.detail && summary.detail !== summary.headline) {
    parts.push(summary.detail);
  }
  return parts.join(" · ");
}

export function buildReopenDiscussionInput(
  chain: SubjectHistoryChain,
  options?: ReopenDiscussionInputOptions,
): ReopenDiscussionContext {
  const targetEntry =
    (options?.runId ? chain.runs.find((entry) => entry.run.runId === options.runId) : undefined) ??
    chain.latestRun;

  const previousSummary = formatPreviousSummaryLine(targetEntry);
  const reopenAttempt = chain.totalRuns + 1;
  const project = options?.project?.trim() || chain.project || "";
  const extraContext = normalizeWhitespace(options?.extraContext ?? "");
  const previousRequirement = extractRequirementFromRunResult(targetEntry.run.result);

  const briefLines: Array<string> = [
    `[Reopen #${reopenAttempt - 1} from ${targetEntry.run.runId}]`,
    `Previous outcome: ${previousSummary}`,
  ];
  if (previousRequirement && previousRequirement !== chain.title) {
    briefLines.push(`Previous requirement: ${previousRequirement}`);
  }
  if (extraContext !== "") {
    briefLines.push(`Follow-up focus: ${extraContext}`);
  }
  const brief = briefLines.join("\n");
  const requirement = `${chain.title}\n\n${brief}`;

  return {
    subjectKey: chain.subjectKey,
    subject: chain.effectiveSubject,
    title: chain.title,
    brief,
    requirement,
    project,
    previousRunId: targetEntry.run.runId,
    previousVersion: targetEntry.version,
    previousStatus: targetEntry.status,
    previousSummary,
    reopenAttempt,
    buildWorkflowStartInput: (params) => {
      const resolvedProject = params.project?.trim() || project;
      const input: PrdDiscussionPayload = {
        requirement,
        project: resolvedProject,
        ...(params.seats !== undefined ? { seats: params.seats } : {}),
        ...(params.moderator !== undefined ? { moderator: params.moderator } : {}),
        ...(params.maxRounds !== undefined ? { maxRounds: params.maxRounds } : {}),
        ...(params.maxExtraRounds !== undefined ? { maxExtraRounds: params.maxExtraRounds } : {}),
        ...(params.convergeAt !== undefined ? { convergeAt: params.convergeAt } : {}),
        ...(params.charBudget !== undefined ? { charBudget: params.charBudget } : {}),
        ...(params.maxElapsedMinutes !== undefined
          ? { maxElapsedMinutes: params.maxElapsedMinutes }
          : {}),
        ...(params.agentTimeout !== undefined ? { agentTimeout: params.agentTimeout } : {}),
        ...(params.drainSeconds !== undefined ? { drainSeconds: params.drainSeconds } : {}),
        ...(params.crossDomain !== undefined ? { crossDomain: params.crossDomain } : {}),
        ...(params.rootCause !== undefined ? { rootCause: params.rootCause } : {}),
        ...(params.skipDesign !== undefined ? { skipDesign: params.skipDesign } : {}),
        ...(params.designGate !== undefined ? { designGate: params.designGate } : {}),
      };
      return {
        environmentId: params.environmentId,
        workflow: PRD_DISCUSSION_WORKFLOW_NAME,
        input,
        idempotencyKey:
          params.idempotencyKey ?? createReopenIdempotencyKey(targetEntry.run.runId, reopenAttempt),
        version: 2,
        subject: chain.effectiveSubject,
      };
    },
  };
}
