import type { ThreadStructure } from "../state/models.ts";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

import { estimateTextTokens, timestampMs } from "./runStructure.ts";
const MAX_TRACKED_ITEMS = 64;
export const RECENT_RATE_TTL_MS = 120_000;

const MAX_CALIBRATION_RUNS = 8;
const MIN_CALIBRATION_VISIBLE_TOKENS = 10;
export const COMPRESSED_REASONING_RATIO = 2;
const MAX_STORED_MODEL_FLAGS = 32;

const compressedReasoningCache = new Map<string, boolean>();
let persistedCompressedModels = new Set<string>();
let lastPersistedCompressedRaw: string | null | undefined;

/**
 * Where the compressed-reasoning flags survive a reload. Web hands in its localStorage; without
 * one the flags last for the session, and each call can measure them again from the projection.
 */
export interface CompressedReasoningStore {
  /** Whether the store can be reached; may throw when storage is blocked. */
  readonly has: () => boolean;
  /** The raw JSON saved by `set`, or null when nothing is saved; may throw. */
  readonly get: () => string | null;
  /** Saves raw JSON; may throw. */
  readonly set: (raw: string) => void;
}

let store: CompressedReasoningStore | null = null;

export function configureCompressedReasoningStore(next: CompressedReasoningStore | null): void {
  store = next;
  lastPersistedCompressedRaw = undefined;
}

type SettledModelRate = {
  readonly tps: number;
  readonly completedAtMs: number;
};

const settledModelRates = new Map<string, SettledModelRate>();

function scopedModelKey(run: OrchestrationV2Run, environmentId: string): string | null {
  const model = run.modelSelection?.model?.trim();
  return model ? `${environmentId}:${run.providerInstanceId}:${model}` : null;
}

export function observedModelRate(
  run: OrchestrationV2Run,
  environmentId: string,
  startedAtMs: number,
  referenceMs: number,
) {
  const key = scopedModelKey(run, environmentId);
  if (!environmentId || key === null) return null;
  const rate = settledModelRates.get(key);
  return rate !== undefined &&
    rate.completedAtMs <= startedAtMs &&
    rate.completedAtMs + RECENT_RATE_TTL_MS > referenceMs
    ? rate
    : null;
}

export function rememberSettledModelRate(
  run: OrchestrationV2Run,
  environmentId: string,
  tps: number,
) {
  const key = scopedModelKey(run, environmentId);
  const completedAtMs = timestampMs(run.completedAt);
  if (!environmentId || key === null || completedAtMs === null) return;
  const previous = settledModelRates.get(key);
  if (
    previous !== undefined &&
    (completedAtMs < previous.completedAtMs ||
      (completedAtMs === previous.completedAtMs && tps === previous.tps))
  )
    return;
  settledModelRates.delete(key);
  if (settledModelRates.size >= MAX_TRACKED_ITEMS) {
    const oldest = settledModelRates.keys().next().value;
    if (oldest !== undefined) settledModelRates.delete(oldest);
  }
  settledModelRates.set(key, { tps, completedAtMs });
}

function readPersistedCompressedModels(): Set<string> {
  try {
    if (store === null || !store.has()) return persistedCompressedModels;
    const raw = store.get();
    if (raw === lastPersistedCompressedRaw) return persistedCompressedModels;
    let parsed: unknown = null;
    try {
      parsed = raw === null ? null : JSON.parse(raw);
    } catch {
      lastPersistedCompressedRaw = raw;
      return persistedCompressedModels;
    }
    const loaded = new Set<string>();
    if (parsed !== null && typeof parsed === "object") {
      for (const [key, value] of Object.entries(parsed)) {
        if (value === true) loaded.add(key);
      }
    }
    lastPersistedCompressedRaw = raw;
    persistedCompressedModels = loaded;
    compressedReasoningCache.clear();
  } catch {
    return persistedCompressedModels;
  }
  return persistedCompressedModels;
}

function rememberCompressedModel(modelKey: string) {
  const stored = new Set(readPersistedCompressedModels());
  if (stored.has(modelKey)) return;
  stored.add(modelKey);
  while (stored.size > MAX_STORED_MODEL_FLAGS) {
    const oldest = stored.values().next().value;
    if (oldest === undefined) break;
    stored.delete(oldest);
  }
  const payload = Object.fromEntries([...stored].map((key) => [key, true]));
  const serialized = JSON.stringify(payload);
  persistedCompressedModels = stored;
  if (store === null) return;
  try {
    if (store.has()) {
      store.set(serialized);
      lastPersistedCompressedRaw = serialized;
    }
  } catch {
    return;
  }
}

export function usesCompressedReasoningSummary(
  projection: ThreadStructure | null,
  activeRun: OrchestrationV2Run,
  environmentId = "",
): boolean {
  const provider = activeRun.providerInstanceId;
  const model = activeRun.modelSelection?.model?.trim();
  const modelKey = scopedModelKey(activeRun, environmentId);
  if (modelKey !== null && readPersistedCompressedModels().has(modelKey)) return true;
  if (projection === null) return false;
  const matchingRuns: Array<{ readonly run: OrchestrationV2Run; readonly completedAtMs: number }> =
    [];
  for (const candidate of projection.runs) {
    if (candidate.status !== "completed" || candidate.providerInstanceId !== provider) continue;
    if (model && candidate.modelSelection?.model?.trim() !== model) continue;
    matchingRuns.push({
      run: candidate,
      completedAtMs: timestampMs(candidate.completedAt) ?? 0,
    });
  }
  if (matchingRuns.length === 0) return false;
  matchingRuns.sort((a, b) => b.completedAtMs - a.completedAtMs || b.run.ordinal - a.run.ordinal);
  const latestId = matchingRuns[0]!.run.id;
  const cacheKey = `${environmentId}:${activeRun.threadId}:${modelKey ?? provider}:${latestId}:${matchingRuns.length}`;
  const cached = compressedReasoningCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const candidateRunIds = new Set(matchingRuns.map(({ run }) => run.id));
  const attemptToRun = new Map<string, OrchestrationV2Run["id"]>();
  for (const attempt of projection.attempts) {
    if (candidateRunIds.has(attempt.runId)) {
      attemptToRun.set(attempt.id, attempt.runId);
    }
  }
  const realByRun = new Map<OrchestrationV2Run["id"], number>();
  for (const turn of projection.providerTurns) {
    if (
      turn.runAttemptId === null ||
      turn.promptDropped === true ||
      turn.turnTokenUsage?.localCommand === true ||
      turn.turnTokenUsage?.usageStatus === "unavailable" ||
      (turn.turnTokenUsage !== undefined && turn.turnTokenUsage.usageScope !== "main_agent")
    ) {
      continue;
    }
    const reasoningTokens = turn.turnTokenUsage?.reasoningTokens;
    if (reasoningTokens === undefined || reasoningTokens <= 0) continue;
    const runId = attemptToRun.get(turn.runAttemptId);
    if (runId === undefined) continue;
    realByRun.set(runId, (realByRun.get(runId) ?? 0) + reasoningTokens);
  }

  let measured: boolean | null = null;
  if (realByRun.size > 0) {
    const visibleByRun = new Map<OrchestrationV2Run["id"], number>();
    for (const item of projection.turnItems) {
      if (
        item.type !== "reasoning" ||
        item.streaming ||
        !("text" in item) ||
        typeof item.text !== "string" ||
        item.text.length === 0
      )
        continue;
      if (item.runId === null || !realByRun.has(item.runId)) continue;
      visibleByRun.set(
        item.runId,
        (visibleByRun.get(item.runId) ?? 0) + estimateTextTokens(item.text),
      );
    }
    let totalReal = 0;
    let totalVisible = 0;
    let sampled = 0;
    for (const { run } of matchingRuns) {
      const real = realByRun.get(run.id) ?? 0;
      const visible = visibleByRun.get(run.id) ?? 0;
      if (real <= 0 || visible < MIN_CALIBRATION_VISIBLE_TOKENS) continue;
      totalReal += real;
      totalVisible += visible;
      sampled += 1;
      if (sampled >= MAX_CALIBRATION_RUNS) break;
    }
    if (totalVisible >= MIN_CALIBRATION_VISIBLE_TOKENS && totalReal > 0) {
      measured = totalReal / totalVisible >= COMPRESSED_REASONING_RATIO;
      if (measured && modelKey) rememberCompressedModel(modelKey);
    }
  }

  if (measured !== null) {
    if (compressedReasoningCache.size >= MAX_TRACKED_ITEMS) {
      const oldest = compressedReasoningCache.keys().next().value;
      if (oldest !== undefined) compressedReasoningCache.delete(oldest);
    }
    compressedReasoningCache.set(cacheKey, measured);
    return measured;
  }

  return false;
}
