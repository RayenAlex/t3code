import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectId,
  ProjectMemoryEntry,
  ProjectMemoryEntryId,
  ProjectMemoryMode,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { use } from "react";

import { projectMemoryEnvironment } from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { TimelineRowCtx } from "./timelineRowContext";

const EMPTY_ENTRIES_BY_RUN = new Map<RunId, ReadonlyArray<ProjectMemoryEntry>>();

export function useThreadMemoryEntriesByRunId(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly mode: ProjectMemoryMode;
}): ReadonlyMap<RunId, ReadonlyArray<ProjectMemoryEntry>> {
  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(input.environmentId));
  const shouldQuery =
    input.enabled &&
    canRead &&
    input.mode === "auto" &&
    input.environmentId !== null &&
    input.projectId !== null &&
    input.threadId !== null;
  const query = useEnvironmentQuery(
    shouldQuery
      ? projectMemoryEnvironment.entriesPage({
          environmentId: input.environmentId,
          input: {
            projectId: input.projectId,
            threadId: input.threadId,
            status: "active",
            limit: 50,
          },
        })
      : null,
  );
  const data = query.data;
  if (!shouldQuery || !data || data.access.decision !== "allowed" || data.mode !== "auto") {
    return EMPTY_ENTRIES_BY_RUN;
  }
  const byRun = new Map<RunId, ProjectMemoryEntry[]>();
  for (const entry of data.entries) {
    if (entry.source.threadId !== input.threadId) continue;
    const runId = entry.source.runId;
    if (!runId) continue;
    const bucket = byRun.get(runId);
    if (bucket) bucket.push(entry);
    else byRun.set(runId, [entry]);
  }
  return byRun.size === 0 ? EMPTY_ENTRIES_BY_RUN : byRun;
}

export function ThreadMemoryCaptureChip(props: {
  readonly runId: RunId | null;
  readonly status: string;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  if (props.status !== "completed" || props.runId === null) return null;
  const entries = ctx.projectMemoryEntriesByRunId?.get(props.runId);
  const onOpen = ctx.onOpenProjectMemoryEntry;
  if (!entries || entries.length === 0 || !onOpen) return null;
  const firstEntryId: ProjectMemoryEntryId = entries[0]!.id;
  const count = entries.length;

  return (
    <div className="mt-2 flex">
      <button
        type="button"
        data-project-memory-capture-chip
        onClick={() => onOpen(firstEntryId)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-success/35 bg-success/10 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-success focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
        <span>
          {gt`${plural(
            { count },
            {
              one: part`Captured +${{ count }} project memory item · View`,
              other: part`Captured +${{ count }} project memory items · View`,
            },
          )}`}
        </span>
      </button>
    </div>
  );
}
