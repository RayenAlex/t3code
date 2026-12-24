import { useAtomValue } from "@effect/atom-react";
import { EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE } from "@t3tools/client-runtime/project-memory";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectMemoryCategory,
  ProjectMemoryEntryId,
  ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { use, useState } from "react";

import { cn } from "../../lib/utils";
import {
  PROJECT_MEMORY_CATEGORY_SHORT_LABELS,
  projectMemoryEnvironment,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TimelineRowCtx } from "./timelineRowContext";

export interface ThreadMemoryCapturedChipItem {
  readonly id: ProjectMemoryEntryId;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly isFresh?: boolean;
}

const MAX_VISIBLE_CHIPS = 3;
const EMPTY_ENTRIES_BY_RUN = new Map<RunId, ReadonlyArray<ThreadMemoryCapturedChipItem>>();

export function useThreadMemoryEntriesByRunId(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly mode: ProjectMemoryMode;
}): ReadonlyMap<RunId, ReadonlyArray<ThreadMemoryCapturedChipItem>> {
  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(input.environmentId));
  const shouldQuery =
    input.enabled &&
    canRead &&
    input.mode !== "off" &&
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
  const liveAtom =
    input.environmentId !== null && input.threadId !== null
      ? projectMemoryEnvironment.threadLiveState(input.environmentId, input.threadId)
      : null;
  const liveState = useAtomValue(
    liveAtom ?? projectMemoryEnvironment.threadLiveState("" as EnvironmentId, "" as ThreadId),
  );
  const resolvedLive = liveAtom !== null ? liveState : EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE;

  if (!shouldQuery) {
    return EMPTY_ENTRIES_BY_RUN;
  }

  const data = query.data;
  const lastApplied = resolvedLive.lastApplied;
  const byRun = new Map<RunId, ThreadMemoryCapturedChipItem[]>();

  if (data && data.access.decision === "allowed" && data.mode !== "off") {
    for (const entry of data.entries) {
      if (entry.source.threadId !== input.threadId) continue;
      const runId = entry.source.runId;
      if (!runId) continue;
      const item: ThreadMemoryCapturedChipItem = {
        id: entry.id,
        category: entry.category,
        title: entry.title,
        ...(lastApplied !== null && lastApplied.runId === runId ? { isFresh: true } : {}),
      };
      const bucket = byRun.get(runId);
      if (bucket) bucket.push(item);
      else byRun.set(runId, [item]);
    }
  }

  // Merge newly applied live entries immediately before the persisted entriesPage refetch settles.
  if (lastApplied !== null && lastApplied.entries.length > 0) {
    const existing = byRun.get(lastApplied.runId);
    if (!existing || existing.length === 0) {
      byRun.set(
        lastApplied.runId,
        lastApplied.entries.map((entry) => ({
          id: entry.id,
          category: entry.category,
          title: entry.title,
          isFresh: true,
        })),
      );
    }
  }

  return byRun.size === 0 ? EMPTY_ENTRIES_BY_RUN : byRun;
}

export function ThreadMemoryCaptureChip(props: {
  readonly runId: RunId | null;
  readonly status: string;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);

  if (props.status !== "completed" || props.runId === null) return null;
  const entries = ctx.projectMemoryEntriesByRunId?.get(props.runId);
  const onOpen = ctx.onOpenProjectMemoryEntry;
  if (!entries || entries.length === 0 || !onOpen) return null;

  const hasOverflow = entries.length > MAX_VISIBLE_CHIPS;
  const visibleEntries = expanded || !hasOverflow ? entries : entries.slice(0, MAX_VISIBLE_CHIPS);
  const hiddenCount = entries.length - MAX_VISIBLE_CHIPS;

  return (
    <div
      data-project-memory-capture-row
      className={cn(
        "mt-2 flex items-center gap-1.5",
        expanded || !hasOverflow ? "flex-wrap" : "flex-nowrap overflow-hidden",
      )}
    >
      {visibleEntries.map((entry) => {
        const categoryLabel = messages(PROJECT_MEMORY_CATEGORY_SHORT_LABELS[entry.category]);
        const fullLabel = `${categoryLabel} · ${entry.title}`;
        return (
          <SharedTooltipTrigger
            key={entry.id}
            label={fullLabel}
            render={
              <button
                type="button"
                data-project-memory-capture-chip
                onClick={() => onOpen(entry.id)}
                className={cn(
                  "inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2 py-0.5 text-2xs font-medium whitespace-nowrap text-foreground transition-colors hover:border-foreground/25 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                  expanded || !hasOverflow ? "max-w-56 flex-none" : "max-w-40 flex-[0_1_auto]",
                  entry.isFresh ? "motion-safe:animate-pm-chip-settle" : null,
                )}
              >
                <span className="shrink-0 text-3xs text-foreground" aria-hidden>
                  ✦
                </span>
                <span className="truncate">{fullLabel}</span>
              </button>
            }
          />
        );
      })}
      {hasOverflow ? (
        <button
          type="button"
          data-project-memory-capture-overflow
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-lg border border-dashed border-foreground/20 bg-secondary px-2 py-0.5 font-mono text-2xs font-medium whitespace-nowrap text-foreground transition-colors hover:border-solid hover:border-foreground/30 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
        >
          {expanded ? (
            <>
              <span>
                <T>Collapse</T>
              </span>
              <ChevronUpIcon className="size-3 shrink-0" aria-hidden />
            </>
          ) : (
            <>
              <span className="tabular-nums">
                {gt`${plural(
                  { count: hiddenCount },
                  {
                    one: part`+${{ count: hiddenCount }} item`,
                    other: part`+${{ count: hiddenCount }} items`,
                  },
                )}`}
              </span>
              <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
            </>
          )}
        </button>
      ) : null}
    </div>
  );
}
