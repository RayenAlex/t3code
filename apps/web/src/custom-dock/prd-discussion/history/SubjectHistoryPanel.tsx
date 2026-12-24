import type { WorkflowQuestion, WorkflowRun, WorkflowRunStatus } from "@t3tools/contracts/workflow";
import { T, Var, useGT } from "gt-react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Clock,
  FolderGit2,
  History,
  Layers,
  RotateCcw,
  Search,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { cn } from "../../../lib/utils";
import {
  buildReopenDiscussionInput,
  buildSubjectHistoryChains,
  filterSubjectHistoryChains,
  findAdjacentSubjectRuns,
  type ReopenDiscussionContext,
  type SubjectHistoryChain,
  type SubjectHistoryStatusFilter,
  type SubjectRunEntry,
} from "./subjectHistory";

export interface SubjectHistoryPanelProps {
  readonly runs: ReadonlyArray<WorkflowRun>;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion> | undefined;
  readonly selectedRunId?: string | null | undefined;
  readonly initialStatusFilter?: SubjectHistoryStatusFilter | undefined;
  readonly onSelectRun?: ((runId: string) => void) | undefined;
  readonly onReopenSubject?: ((context: ReopenDiscussionContext) => void) | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

type StatusBadgeVariant = "success" | "warning" | "info" | "error" | "secondary";

function statusBadgeVariant(status: WorkflowRunStatus): StatusBadgeVariant {
  switch (status) {
    case "completed":
      return "success";
    case "waiting":
    case "paused":
      return "warning";
    case "running":
      return "info";
    case "stopped":
    case "cancelled":
      return "error";
    case "skipped":
      return "secondary";
  }
}

function statusDotClass(status: WorkflowRunStatus, selected: boolean): string {
  if (selected) {
    return "border-primary bg-primary ring-2 ring-primary/25";
  }
  switch (status) {
    case "completed":
      return "border-success bg-success/80";
    case "waiting":
    case "paused":
      return "border-warning bg-warning/80";
    case "running":
      return "border-info bg-info/80";
    case "stopped":
    case "cancelled":
      return "border-destructive bg-destructive/80";
    case "skipped":
      return "border-border bg-muted-foreground/50";
  }
}

function StatusLabel({ status }: { readonly status: WorkflowRunStatus }) {
  switch (status) {
    case "running":
      return <T>Running</T>;
    case "waiting":
      return <T>Needs verdict</T>;
    case "paused":
      return <T>Paused</T>;
    case "completed":
      return <T>Completed</T>;
    case "stopped":
      return <T>Stopped</T>;
    case "skipped":
      return <T>Skipped</T>;
    case "cancelled":
      return <T>Cancelled</T>;
  }
}

function formatRunTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function VerdictSummaryRow({ entry }: { readonly entry: SubjectRunEntry }) {
  const summary = entry.verdictSummary;
  if (summary.decisionCounts !== null) {
    return (
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        <Badge size="sm" variant="success">
          <T>
            Adopt <Var>{summary.decisionCounts.adopt}</Var>
          </T>
        </Badge>
        <Badge size="sm" variant="info">
          <T>
            Merge <Var>{summary.decisionCounts.merge}</Var>
          </T>
        </Badge>
        <Badge size="sm" variant="secondary">
          <T>
            Defer <Var>{summary.decisionCounts.defer}</Var>
          </T>
        </Badge>
        {summary.detail && <span className="truncate">{summary.detail}</span>}
      </div>
    );
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
      <span className="font-medium text-foreground/80">{summary.headline}</span>
      {summary.detail && summary.detail !== summary.headline && (
        <span className="truncate">{summary.detail}</span>
      )}
      {summary.consensusCount !== null && summary.stillOpenCount !== null && (
        <span className="font-mono">
          ({summary.consensusCount}✓ / {summary.stillOpenCount}?)
        </span>
      )}
    </div>
  );
}

function ChainCard({
  chain,
  selectedRunId,
  compact,
  onSelectRun,
  onReopenSubject,
}: {
  readonly chain: SubjectHistoryChain;
  readonly selectedRunId: string | null;
  readonly compact: boolean;
  readonly onSelectRun?: ((runId: string) => void) | undefined;
  readonly onReopenSubject?: ((context: ReopenDiscussionContext) => void) | undefined;
}) {
  const gt = useGT();
  const containsSelected =
    selectedRunId !== null && chain.runs.some((entry) => entry.run.runId === selectedRunId);

  return (
    <article
      data-prd-history-chain={chain.subjectKey}
      data-degraded-single={chain.isDegradedSingle ? "true" : "false"}
      className={cn(
        "flex flex-col gap-3 rounded-xl border bg-card transition-colors",
        compact ? "p-3" : "p-4",
        containsSelected ? "border-primary/50 bg-card shadow-xs" : "border-border",
      )}
    >
      <header className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate text-sm font-semibold text-foreground">{chain.title}</h3>
            <Badge size="sm" variant={statusBadgeVariant(chain.latestStatus)}>
              <StatusLabel status={chain.latestStatus} />
            </Badge>
            {chain.reopenCount > 0 && (
              <Badge size="sm" variant="info" data-prd-history-reopen-badge="">
                <RotateCcw className="size-2.5" />
                <T>
                  Reopened ×<Var>{chain.reopenCount}</Var>
                </T>
              </Badge>
            )}
            {chain.isDegradedSingle && (
              <Badge size="sm" variant="outline" data-prd-history-unlinked-badge="">
                <AlertTriangle className="size-2.5" />
                <T>No subject link</T>
              </Badge>
            )}
            {chain.hasOpenQuestion && (
              <Badge size="sm" variant="warning">
                <T>Needs you</T>
              </Badge>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
            {chain.project && (
              <span className="inline-flex max-w-full items-center gap-1 truncate font-mono">
                <FolderGit2 className="size-3 shrink-0" />
                <span className="truncate">{chain.project}</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              <Layers className="size-3 shrink-0" />
              <T>
                <Var>{chain.totalRuns}</Var> runs
              </T>
            </span>
            {chain.totalRounds > 0 && (
              <span className="inline-flex items-center gap-1">
                <Clock className="size-3 shrink-0" />
                <T>
                  <Var>{chain.totalRounds}</Var> total rounds
                </T>
              </span>
            )}
          </div>
        </div>

        {onReopenSubject && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-prd-history-reopen-btn={chain.subjectKey}
            aria-label={gt`Reopen discussion for ${chain.title}`}
            onClick={() => onReopenSubject(buildReopenDiscussionInput(chain))}
          >
            <RotateCcw className="size-3" />
            <T>Reopen discussion</T>
          </Button>
        )}
      </header>

      <ol className="relative ml-2 flex flex-col gap-2 border-l border-border pl-4">
        {chain.runs.map((entry) => {
          const isSelected = selectedRunId === entry.run.runId;
          return (
            <li
              key={entry.run.runId}
              data-prd-history-run={entry.run.runId}
              data-selected={isSelected ? "true" : "false"}
              className="relative"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -left-[21px] top-3 size-2.5 rounded-full border",
                  statusDotClass(entry.status, isSelected),
                )}
              />
              <button
                type="button"
                data-prd-history-select-run={entry.run.runId}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => onSelectRun?.(entry.run.runId)}
                className={cn(
                  "flex w-full flex-col rounded-lg border px-3 py-2 text-left transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isSelected
                    ? "border-primary/60 bg-primary/8 dark:bg-primary/14"
                    : "border-border/80 bg-background hover:border-border hover:bg-muted/40",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-2xs font-semibold text-foreground">
                      #{entry.sequenceNumber}
                    </span>
                    <Badge size="sm" variant={entry.isReopen ? "info" : "secondary"}>
                      {entry.isReopen ? (
                        <T>
                          Reopen <Var>{entry.reopenIndex}</Var>
                        </T>
                      ) : (
                        <T>Initial</T>
                      )}
                    </Badge>
                    <Badge size="sm" variant="outline" data-prd-history-version="">
                      v{entry.version}
                    </Badge>
                    <Badge size="sm" variant={statusBadgeVariant(entry.status)}>
                      <StatusLabel status={entry.status} />
                    </Badge>
                    {entry.hasOpenQuestion && (
                      <Badge size="sm" variant="warning">
                        <T>Gate open</T>
                      </Badge>
                    )}
                    {isSelected && (
                      <Badge size="sm" variant="default" data-prd-history-selected-badge="">
                        <T>Current</T>
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center gap-2 text-2xs text-muted-foreground">
                    {entry.roundsRun !== null && (
                      <span className="font-mono">
                        <T>
                          <Var>{entry.roundsRun}</Var>r
                        </T>
                      </span>
                    )}
                    <span>{formatRunTime(entry.run.startedAt)}</span>
                  </div>
                </div>

                <VerdictSummaryRow entry={entry} />

                <div className="mt-1 truncate font-mono text-2xs text-muted-foreground/80">
                  {entry.run.runId}
                </div>
              </button>
            </li>
          );
        })}
      </ol>
    </article>
  );
}

const FILTER_OPTIONS: ReadonlyArray<{
  readonly value: SubjectHistoryStatusFilter;
  readonly label: "all" | "active" | "needs_you" | "completed" | "failed";
}> = [
  { value: "all", label: "all" },
  { value: "active", label: "active" },
  { value: "needs_you", label: "needs_you" },
  { value: "completed", label: "completed" },
  { value: "failed", label: "failed" },
];

function FilterOptionLabel({
  label,
}: {
  readonly label: "all" | "active" | "needs_you" | "completed" | "failed";
}) {
  switch (label) {
    case "all":
      return <T>All</T>;
    case "active":
      return <T>Active</T>;
    case "needs_you":
      return <T>Needs you</T>;
    case "completed":
      return <T>Completed</T>;
    case "failed":
      return <T>Stopped / Cancelled</T>;
  }
}

export function SubjectHistoryPanel({
  runs,
  openQuestions,
  selectedRunId = null,
  initialStatusFilter = "all",
  onSelectRun,
  onReopenSubject,
  compact = false,
  className,
}: SubjectHistoryPanelProps) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<SubjectHistoryStatusFilter>(initialStatusFilter);

  const chains = buildSubjectHistoryChains(runs, { openQuestions });
  const filteredChains = filterSubjectHistoryChains(chains, {
    query,
    status: statusFilter,
  });
  const adjacent = findAdjacentSubjectRuns(chains, selectedRunId);

  return (
    <section
      data-prd-subject-history-panel=""
      className={cn("flex flex-col gap-3 text-foreground", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <History className="size-4 text-primary" />
          <h2 className="text-sm font-semibold">
            <T>Subject Discussion History</T>
          </h2>
          <Badge size="sm" variant="secondary" data-prd-history-chain-count="">
            <T>
              <Var>{chains.length}</Var> subjects
            </T>
          </Badge>
        </div>

        {adjacent && (adjacent.previousRun || adjacent.nextRun) && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-prd-history-prev=""
              disabled={adjacent.previousRun === null || onSelectRun === undefined}
              onClick={() => {
                if (adjacent.previousRun) {
                  onSelectRun?.(adjacent.previousRun.run.runId);
                }
              }}
            >
              <ChevronLeft className="size-3.5" />
              <T>Previous run</T>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-prd-history-next=""
              disabled={adjacent.nextRun === null || onSelectRun === undefined}
              onClick={() => {
                if (adjacent.nextRun) {
                  onSelectRun?.(adjacent.nextRun.run.runId);
                }
              }}
            >
              <T>Next run</T>
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {chains.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-48 flex-1 items-center gap-2">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              value={query}
              data-prd-history-search=""
              placeholder={gt`Search by subject, run ID, or verdict...`}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {FILTER_OPTIONS.map((option) => {
              const active = statusFilter === option.value;
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="xs"
                  variant={active ? "secondary" : "ghost"}
                  data-prd-history-filter={option.value}
                  onClick={() => setStatusFilter(option.value)}
                >
                  <FilterOptionLabel label={option.label} />
                </Button>
              );
            })}
          </div>
        </div>
      )}

      {chains.length === 0 ? (
        <div
          data-prd-history-empty=""
          className="rounded-xl border border-dashed border-border bg-card p-6 text-center text-xs text-muted-foreground"
        >
          <T>No PRD discussion runs recorded yet. Discussions sharing a subject will chain here.</T>
        </div>
      ) : filteredChains.length === 0 ? (
        <div
          data-prd-history-no-match=""
          className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card p-6 text-center text-xs text-muted-foreground"
        >
          <span>
            <T>No discussion chains match the current search or status filter.</T>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              setQuery("");
              setStatusFilter("all");
            }}
          >
            <T>Reset filters</T>
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {filteredChains.map((chain) => (
            <ChainCard
              key={chain.subjectKey}
              chain={chain}
              selectedRunId={selectedRunId}
              compact={compact}
              onSelectRun={onSelectRun}
              onReopenSubject={onReopenSubject}
            />
          ))}
        </div>
      )}
    </section>
  );
}
