import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE,
  type ProjectMemoryThreadDeliveredSnapshot,
} from "@t3tools/client-runtime/project-memory";
import {
  parseProjectMemorySnapshotEntryPreviews,
  type ProjectMemoryEventEntryPreview,
  type ProjectMemoryFrozenSnapshot,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BookMarkedIcon, ChevronDownIcon } from "lucide-react";
import { use, useState } from "react";

import { cn } from "../../lib/utils";
import {
  PROJECT_MEMORY_CATEGORY_SHORT_LABELS,
  projectMemoryEnvironment,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TimelineRowCtx } from "./timelineRowContext";

export interface ThreadMemoryDeliveredDisplay {
  readonly revision: number;
  readonly entryCount: number;
  readonly entries: ReadonlyArray<ProjectMemoryEventEntryPreview>;
  readonly isLive: boolean;
}

const EMPTY_DELIVERED_BY_RUN = new Map<RunId, ThreadMemoryDeliveredDisplay>();

export interface ThreadMemoryAnchorRun {
  readonly id: RunId;
  readonly requestedAt: DateTime.Utc;
  readonly startedAt?: DateTime.Utc | null;
}

function resolveFrozenSnapshotAnchorRunId(
  runs: ReadonlyArray<ThreadMemoryAnchorRun>,
  snapshot: Pick<ProjectMemoryFrozenSnapshot, "frozenAt" | "lastDeliveredAt">,
): RunId | null {
  if (runs.length === 0) return null;
  const targetIso = snapshot.lastDeliveredAt ?? snapshot.frozenAt;
  let matched: RunId | null = null;
  for (const run of runs) {
    const runIso = DateTime.formatIso(run.startedAt ?? run.requestedAt);
    if (runIso <= targetIso) {
      matched = run.id;
    } else {
      break;
    }
  }
  return matched ?? runs[0]!.id;
}

function toDisplay(
  delivered: ProjectMemoryThreadDeliveredSnapshot,
  isLive: boolean,
): ThreadMemoryDeliveredDisplay {
  return {
    revision: delivered.revision,
    entryCount: delivered.entryCount,
    entries: delivered.entries,
    isLive,
  };
}

export function useThreadMemoryDeliveredByRunId(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly mode: ProjectMemoryMode;
  readonly runs: ReadonlyArray<ThreadMemoryAnchorRun>;
}): ReadonlyMap<RunId, ThreadMemoryDeliveredDisplay> {
  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(input.environmentId));
  const shouldRead =
    input.enabled &&
    canRead &&
    input.mode !== "off" &&
    input.environmentId !== null &&
    input.projectId !== null &&
    input.threadId !== null;
  const frozenQuery = useEnvironmentQuery(
    shouldRead
      ? projectMemoryEnvironment.frozenSnapshot({
          environmentId: input.environmentId,
          input: {
            projectId: input.projectId,
            threadId: input.threadId,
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

  if (!shouldRead) return EMPTY_DELIVERED_BY_RUN;

  const byRun = new Map<RunId, ThreadMemoryDeliveredDisplay>();
  for (const [runId, delivered] of resolvedLive.deliveredByRunId) {
    if (delivered.entryCount > 0) {
      byRun.set(runId, toDisplay(delivered, true));
    }
  }

  const frozenData = frozenQuery.data;
  const snapshot =
    frozenData?.access.decision === "allowed" && frozenData.mode !== "off"
      ? frozenData.snapshot
      : null;
  if (
    snapshot !== null &&
    snapshot.entryCount > 0 &&
    (snapshot.deliveryState !== "dropped" || snapshot.lastDeliveredAt !== null)
  ) {
    const anchorRunId = resolveFrozenSnapshotAnchorRunId(input.runs, snapshot);
    if (anchorRunId !== null && !byRun.has(anchorRunId)) {
      byRun.set(anchorRunId, {
        revision: snapshot.revision,
        entryCount: snapshot.entryCount,
        entries: parseProjectMemorySnapshotEntryPreviews(snapshot.renderedContent),
        isLive: false,
      });
    }
  }

  return byRun.size === 0 ? EMPTY_DELIVERED_BY_RUN : byRun;
}

export function ThreadMemoryReadPillButton(props: {
  readonly delivered: ThreadMemoryDeliveredDisplay;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const count = props.delivered.entryCount;
  const revision = props.delivered.revision;

  return (
    <button
      type="button"
      data-project-memory-read-pill
      aria-expanded={props.open}
      onClick={props.onToggle}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-foreground/15 bg-secondary px-2.5 py-0.5 text-2xs font-medium text-foreground transition-colors hover:border-foreground/25 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
        props.delivered.isLive ? "motion-safe:animate-pm-read-pill-flash" : null,
      )}
    >
      <BookMarkedIcon className="size-3 shrink-0 text-foreground/80" aria-hidden />
      <span className="tabular-nums">
        {gt`${plural(
          { count },
          {
            one: part`Loaded project memory · v${{ revision }} · ${{ count }} item`,
            other: part`Loaded project memory · v${{ revision }} · ${{ count }} items`,
          },
        )}`}
      </span>
      <ChevronDownIcon
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
          props.open ? "rotate-180" : null,
        )}
        aria-hidden
      />
    </button>
  );
}

export function ThreadMemoryReadDrawer(props: {
  readonly delivered: ThreadMemoryDeliveredDisplay;
  readonly className?: string;
}) {
  const ctx = use(TimelineRowCtx);
  const messages = useMessages();
  const onOpenEntry = ctx.onOpenProjectMemoryEntry;

  return (
    <div
      data-project-memory-read-drawer
      className={cn(
        "mt-1.5 flex flex-col gap-1 rounded-lg border border-border bg-secondary/70 px-2.5 py-2 text-2xs",
        props.className,
      )}
    >
      {props.delivered.entries.length > 0 ? (
        props.delivered.entries.map((entry) => {
          const categoryLabel = messages(PROJECT_MEMORY_CATEGORY_SHORT_LABELS[entry.category]);
          if (!onOpenEntry) {
            return (
              <div key={entry.id} className="flex min-w-0 items-center gap-1.5 text-foreground">
                <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 font-mono text-3xs font-medium text-foreground">
                  {categoryLabel}
                </span>
                <span className="min-w-0 truncate">{entry.title}</span>
              </div>
            );
          }
          return (
            <SharedTooltipTrigger
              key={entry.id}
              label={`${categoryLabel} · ${entry.title}`}
              render={
                <button
                  type="button"
                  onClick={() => onOpenEntry(entry.id)}
                  className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 font-mono text-3xs font-medium text-foreground">
                    {categoryLabel}
                  </span>
                  <span className="min-w-0 truncate">{entry.title}</span>
                </button>
              }
            />
          );
        })
      ) : (
        <span className="text-muted-foreground">
          <T>Frozen project memory snapshot injected into this turn.</T>
        </span>
      )}
    </div>
  );
}

export function ThreadMemoryReadPillBlock(props: {
  readonly runId: RunId;
  readonly className?: string;
}) {
  const ctx = use(TimelineRowCtx);
  const [open, setOpen] = useState(false);
  const delivered = ctx.projectMemoryDeliveredByRunId?.get(props.runId);
  if (!delivered) return null;

  return (
    <div className={cn("mb-1.5 flex flex-col items-start", props.className)}>
      <ThreadMemoryReadPillButton
        delivered={delivered}
        open={open}
        onToggle={() => setOpen((current) => !current)}
      />
      {open ? <ThreadMemoryReadDrawer delivered={delivered} className="w-full" /> : null}
    </div>
  );
}
