import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";

import type { CustomDockThreadSnapshot, RunHistory, RunSummary, ThreadMeta } from "../host/types";
import { deriveActivitySnapshot } from "./activity";
import { derivePlanSnapshot } from "./plans";
import {
  deriveContextWindowMetrics,
  deriveRunTelemetry,
  deriveRecentRunsTelemetry,
} from "./telemetry";
import {
  deriveLiveOutputProgress,
  latestResponseTokens,
  type LiveOutputProgress,
} from "@t3tools/client-runtime/state/models";
import { isTerminalRun, latestDockRun } from "./runStructure";

export {
  deriveTurnOutputProgress,
  type LiveOutputProgress,
} from "@t3tools/client-runtime/state/models";

type PendingWrites = {
  queued: Map<string, RunSummary>;
  written: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | null;
};
const writes = new WeakMap<RunHistory, Map<string, PendingWrites>>();

function queueSummaries(history: RunHistory, scope: ThreadMeta, summaries: readonly RunSummary[]) {
  let scopes = writes.get(history);
  if (!scopes) writes.set(history, (scopes = new Map()));
  const key = JSON.stringify([scope.environmentId, scope.threadId]);
  let state = scopes.get(key);
  if (!state) scopes.set(key, (state = { queued: new Map(), written: new Map(), timer: null }));
  for (const summary of summaries) {
    if (state.written.get(summary.runId) === JSON.stringify(summary))
      state.queued.delete(summary.runId);
    else state.queued.set(summary.runId, summary);
  }
  if (state.timer !== null || state.queued.size === 0) return;
  const pending = state;
  pending.timer = setTimeout(() => {
    pending.timer = null;
    const batch = [...pending.queued.values()];
    pending.queued.clear();
    for (const summary of batch) {
      pending.written.set(summary.runId, JSON.stringify(summary));
      const oldest = pending.written.keys().next().value;
      if (pending.written.size > 50 && oldest !== undefined) pending.written.delete(oldest);
      void history.put(scope, summary).catch(() => pending.written.delete(summary.runId));
    }
  }, 250);
}

export function deriveDockSnapshot(
  projection: ThreadStructure,
  scope: ThreadMeta,
  nowMs: number,
  cached: readonly RunSummary[],
) {
  const recentRuns = deriveRecentRunsTelemetry(projection, cached, nowMs, scope.environmentId);
  const run = latestDockRun(projection);
  return {
    threadMeta: scope,
    contextWindow: deriveContextWindowMetrics(projection),
    currentRun: run
      ? (recentRuns.find(({ runId }) => runId === run.id) ??
        deriveRunTelemetry(projection, run, nowMs, scope.environmentId))
      : null,
    latestResponseTokens: latestResponseTokens(projection, run),
    liveOutputProgress: deriveLiveOutputProgress(projection, run),
    recentRuns,
    plans: derivePlanSnapshot(projection, nowMs),
    activity: deriveActivitySnapshot(projection, nowMs),
  } satisfies CustomDockThreadSnapshot & {
    latestResponseTokens: number | null;
    liveOutputProgress: LiveOutputProgress | null;
  };
}

export function rememberDockRuns(
  history: RunHistory,
  scope: ThreadMeta,
  runs: ThreadStructure["runs"],
  recentRuns: CustomDockThreadSnapshot["recentRuns"],
) {
  const finished = new Map(
    runs
      .filter(
        (run) => isTerminalRun(run) && run.status !== "rolled_back" && run.completedAt !== null,
      )
      .map((run) => [run.id, run.completedAt]),
  );
  queueSummaries(
    history,
    scope,
    recentRuns.flatMap((telemetry) => {
      const completedAt = finished.get(telemetry.runId);
      return telemetry.status === "complete" && completedAt
        ? [
            {
              ...telemetry,
              status: "complete" as const,
              completedAt: DateTime.formatIso(completedAt),
            },
          ]
        : [];
    }),
  );
}
