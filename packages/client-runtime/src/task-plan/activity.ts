import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ActivitySnapshot } from "./types.ts";
import {
  isHumanRequest,
  isTerminalRun,
  isToolItem,
  latestDockRun,
  runRequestScope,
  timestampMs,
} from "./runStructure.ts";

const VERIFY_COMMAND =
  /^(?:(?:(?:npm|pnpm|bun|yarn|vp|npx)\s+(?:run\s+)?)?(?:test(?:\s|:|$)|check(?::\S+)?(?:\s|$)|typecheck(?:\s|:|$)|lint(?:\s|:|$)|build(?:\s|:|$)|vitest\b|jest\b|tsc\b|oxlint\b|eslint\b|pytest\b)|(?:go|cargo|dotnet|mvn|gradle)\s+(?:test|check|verify|compile|package)\b)/iu;
const READ_ONLY_COMMAND =
  /^(?:rg|grep|egrep|fgrep|fd|find|ls|tree|cat|head|tail|sed\s+-n|awk|wc|stat|file|which|pwd|echo|git\s+(?:status|diff|log|show|branch|rev-parse|ls-files))\b/iu;

const MAX_ACTION_DETAIL = 48;

export type LiveActivityAction = {
  readonly kind:
    | "queued"
    | "starting"
    | "thinking"
    | "replying"
    | "command"
    | "file_change"
    | "search"
    | "tool"
    | "subagent"
    | "needs_you";
  readonly detail: string | null;
};

type DockFile = { path: string; additions?: number; deletions?: number };

type DockSubagent = {
  id: string;
  name: string | null;
  childThreadId: ScopedThreadRef["threadId"] | null;
  remoteChild?: OrchestrationV2RemoteTaskChild;
};

function splitShellSegments(command: string): string[] {
  return command
    .split(/&&|\|\||;/u)
    .map((segment) =>
      segment
        .trim()
        .replace(/^cd\s+\S+\s*$/iu, "")
        .trim(),
    )
    .filter((segment) => segment.length > 0);
}

export function classifyCommandRole(command: string): "verify" | "read" | "mutate" {
  const segments = splitShellSegments(command);
  if (segments.length === 0) return "read";
  if (segments.some((segment) => VERIFY_COMMAND.test(segment))) return "verify";
  const allReadOnly = segments.every((segment) => {
    const primary = segment.split("|")[0]?.trim() ?? segment;
    return READ_ONLY_COMMAND.test(primary);
  });
  return allReadOnly ? "read" : "mutate";
}

export function isCompletedVerifySuccess(
  item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>,
): boolean {
  return (
    item.status === "completed" &&
    item.outputIndicatesFailure !== true &&
    (item.exitCode == null || item.exitCode === 0)
  );
}

export function isVerifyFailure(
  item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>,
): boolean {
  return (
    item.status === "failed" ||
    item.outputIndicatesFailure === true ||
    (item.exitCode != null && item.exitCode !== 0)
  );
}

function compactDetail(value: string | null | undefined): string | null {
  if (value == null) return null;
  const collapsed = value.replaceAll(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= MAX_ACTION_DETAIL) return collapsed;
  return `${collapsed.slice(0, MAX_ACTION_DETAIL - 1).trimEnd()}…`;
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/u, "");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

function liveToolAction(item: ThreadStructureTurnItem): LiveActivityAction | null {
  switch (item.type) {
    case "command_execution": {
      const title = compactDetail(item.title);
      return {
        kind: "command",
        detail:
          title === "Ran command"
            ? compactDetail(item.input)
            : (title ?? compactDetail(item.input)),
      };
    }
    case "file_change":
      return { kind: "file_change", detail: compactDetail(fileBasename(item.fileName)) };
    case "file_search":
      return { kind: "search", detail: compactDetail(item.title ?? item.pattern ?? null) };
    case "web_search":
      return { kind: "search", detail: compactDetail(item.title ?? item.patterns?.[0] ?? null) };
    case "dynamic_tool":
      return { kind: "tool", detail: compactDetail(item.title ?? item.toolName ?? null) };
    default:
      return null;
  }
}

export const STALLED_AFTER_MS = 180_000;

/** The tool calls a run really made, so a footer can count a plan's own run rather than the latest. */
export function countRunToolCalls(items: readonly ThreadStructureTurnItem[]): number {
  return items.filter((item) => isToolItem(item) && !item.toolNonExecutionKind).length;
}

export function deriveRunLiveliness(projection: ThreadStructure, fallbackMs: number | null = null) {
  const run = latestDockRun(projection);
  const items = (projection.turnItems ?? []).filter(
    (item) => run !== null && item.runId === run.id,
  );
  const active =
    run !== null && !isTerminalRun(run) && (run.status !== "queued" || run.startedAt != null);
  // Only the run's own open requests count: one an earlier run left pending is not this run waiting.
  const ownsRequest = run === null ? null : runRequestScope({ projection, run });
  const waitingForUser = (projection.runtimeRequests ?? []).some(
    (request) =>
      request.status === "pending" &&
      isHumanRequest(request) &&
      (ownsRequest === null || ownsRequest(request)),
  );
  const waiting =
    run?.status === "waiting" ||
    items.some(
      (item) => item.status === "waiting" && (isToolItem(item) || item.type === "subagent"),
    );
  let lastUpdateMs: number | null =
    timestampMs(run?.workStartedAt) ??
    timestampMs(run?.startedAt) ??
    timestampMs(run?.requestedAt) ??
    fallbackMs;
  for (const item of items) {
    if (!("updatedAt" in item)) continue;
    const at = timestampMs(item.updatedAt);
    if (lastUpdateMs === null) lastUpdateMs = at;
    else if (at !== null) lastUpdateMs = Math.max(lastUpdateMs, at);
  }
  return { items, active, waitingForUser, waiting, lastUpdateMs };
}

export function deriveActivitySnapshot(projection: ThreadStructure, nowMs: number) {
  const run = latestDockRun(projection);
  const {
    items,
    active,
    waitingForUser: pending,
    lastUpdateMs,
  } = deriveRunLiveliness(projection, nowMs);
  const lastUpdate = lastUpdateMs ?? nowMs;
  const ordered = [...items].sort((a, b) => a.ordinal - b.ordinal);
  const activeTool = ordered.findLast(
    (item) => isToolItem(item) && (item.status === "running" || item.status === "waiting"),
  );
  const activeSubagent = ordered.findLast(
    (item): item is Extract<typeof item, { type: "subagent" }> =>
      item.type === "subagent" &&
      (item.status === "pending" || item.status === "running" || item.status === "waiting"),
  );
  const toolCount = countRunToolCalls(ordered);
  const workers = projection.subagents ?? [];
  const background =
    workers.some(
      (worker) =>
        worker.status === "pending" || worker.status === "running" || worker.status === "waiting",
    ) ||
    (projection.providerThreads ?? []).some(
      (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
    );
  const phase = pending
    ? "needs_you"
    : !active && run?.status === "failed"
      ? "error"
      : active
        ? nowMs - lastUpdate > STALLED_AFTER_MS
          ? "stuck"
          : "working"
        : background
          ? "background"
          : run?.status === "completed"
            ? "done"
            : "idle";
  const liveAction: LiveActivityAction | null = pending
    ? { kind: "needs_you", detail: null }
    : !active
      ? run?.status === "queued"
        ? { kind: "queued", detail: null }
        : null
      : activeTool !== undefined
        ? liveToolAction(activeTool)
        : activeSubagent !== undefined
          ? { kind: "subagent", detail: compactDetail(activeSubagent.title) }
          : ordered.some(
                (item) =>
                  item.type === "assistant_message" &&
                  (item.streaming || item.status === "running"),
              )
            ? { kind: "replying", detail: null }
            : ordered.some(
                  (item) =>
                    item.type === "reasoning" && (item.streaming || item.status === "running"),
                )
              ? { kind: "thinking", detail: null }
              : run?.status === "preparing" || run?.status === "starting"
                ? { kind: "starting", detail: null }
                : { kind: "thinking", detail: null };
  const files = new Map<string, DockFile>();
  let lastChange = -Infinity;
  for (const item of ordered) {
    if (item.type !== "file_change" || item.toolNonExecutionKind) continue;
    const { fileName, additions, deletions } = item;
    files.set(fileName, {
      path: fileName,
      ...(additions === undefined ? {} : { additions }),
      ...(deletions === undefined ? {} : { deletions }),
    });
    lastChange = item.ordinal;
  }
  if (run)
    for (const checkpoint of projection.checkpoints ?? []) {
      if (checkpoint.runId !== run.id || checkpoint.status !== "ready") continue;
      for (const { path, additions, deletions } of checkpoint.files)
        files.set(path, { path, additions, deletions });
    }
  const verificationCommand =
    lastChange === -Infinity
      ? undefined
      : ordered.findLast(
          (item): item is Extract<typeof item, { type: "command_execution" }> =>
            item.type === "command_execution" &&
            !item.toolNonExecutionKind &&
            item.ordinal > lastChange &&
            classifyCommandRole(item.input) === "verify",
        );
  const verification =
    files.size === 0
      ? "unknown"
      : !verificationCommand
        ? "unchecked"
        : isVerifyFailure(verificationCommand)
          ? "failed"
          : isCompletedVerifySuccess(verificationCommand)
            ? "passed"
            : "unknown";
  const subagents = new Map<string, DockSubagent>();
  for (const item of items)
    if (item.type === "subagent") {
      subagents.set(item.subagentId, {
        id: item.subagentId,
        name: item.title,
        childThreadId: item.childThreadId,
        ...(item.remoteChild ? { remoteChild: item.remoteChild } : {}),
      });
    }
  for (const worker of workers)
    if (run != null && worker.runId === run.id) {
      subagents.set(worker.id, {
        id: worker.id,
        name: worker.title,
        childThreadId: worker.childThreadId,
        ...(worker.remoteChild ? { remoteChild: worker.remoteChild } : {}),
      });
    }
  const snapshot = {
    phase,
    changedPaths: [...files.keys()],
    files: [...files.values()],
    subagents: [...subagents.values()],
    childLinks: [...subagents.values()].flatMap((worker) =>
      worker.remoteChild ? [worker.remoteChild] : [],
    ),
    verification,
    activeTool: activeTool?.title ?? null,
    liveAction,
    toolCount,
  } satisfies ActivitySnapshot & {
    files: readonly DockFile[];
    activeTool: string | null;
    liveAction: LiveActivityAction | null;
    toolCount: number;
  };
  return snapshot;
}
