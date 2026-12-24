import type { GitPanelLog, GitPanelRef, GitPanelSnapshot } from "@t3tools/contracts/gitCommitPanel";
import {
  ArrowDownToLineIcon,
  GitBranchIcon,
  HistoryIcon,
  RotateCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import type { GitPanelCopy } from "./copy";
import { BranchTrackArrows, nodeCard, SectionTitle } from "./GitPanelChanges";

function branchName(viewingRef: string) {
  return viewingRef.replace(/^refs\/(?:remotes|heads)\//, "");
}

export function GitPanelHistory({
  copy,
  snapshot,
  log,
  logError,
  pending,
  viewingRef,
  selectionOid,
  canMerge,
  hasStagedChanges,
  mergeNotice,
  canFetch,
  canDelete,
  forceDeleteFallback,
  onDismissForceDeleteFallback,
  onRef,
  onCommit,
  onMerge,
  onFetch,
  onDelete,
}: {
  readonly copy: GitPanelCopy;
  readonly snapshot: GitPanelSnapshot;
  readonly log: GitPanelLog | null;
  readonly logError: string | null;
  readonly pending: boolean;
  readonly viewingRef: string | undefined;
  readonly selectionOid: string | null;
  readonly canMerge: boolean;
  readonly hasStagedChanges: boolean;
  readonly mergeNotice: ReactNode;
  readonly canFetch: boolean;
  readonly canDelete: boolean;
  readonly forceDeleteFallback: { readonly ref: string; readonly oid: string } | null;
  readonly onDismissForceDeleteFallback: () => void;
  readonly onRef: (viewingRef: string | undefined) => void;
  readonly onCommit: (oid: string) => void;
  readonly onMerge: (viewingRef: string, oid: string) => void;
  readonly onFetch: (viewingRef: string) => void;
  readonly onDelete: (
    branch: GitPanelRef,
    options: {
      readonly detachWorktreePath: string | undefined;
      readonly force: boolean;
    },
  ) => void;
}) {
  const checkedOut = snapshot.branch === null ? null : `refs/heads/${snapshot.branch}`;
  const selected = viewingRef ?? checkedOut;
  const source = viewingRef ? snapshot.refs.find((branch) => branch.name === viewingRef) : null;
  const remote = viewingRef?.startsWith("refs/remotes/") ?? false;
  const fetchable = remote && source?.canFetch !== false;
  const unconfiguredRemote = remote && source?.canFetch === false;
  const [deleteCandidate, setDeleteCandidate] = useState<{
    branch: GitPanelRef;
    detachWorktreePath: string | undefined;
    force: boolean;
  } | null>(null);
  const deletePromptId = useId();
  const localBranch = source?.name.startsWith("refs/heads/") ? source : null;
  const localName = localBranch === null ? null : branchName(localBranch.name);
  const occupiedIndex =
    localName === null
      ? -1
      : snapshot.worktrees.findIndex((checkout) => checkout.branch === localName);
  const linkedCheckout = occupiedIndex > 0 ? snapshot.worktrees[occupiedIndex] : undefined;
  const isCurrentBranch = localBranch !== null && localBranch.name === checkedOut;
  const detachWorktreePath =
    !isCurrentBranch && linkedCheckout?.changed === 0 ? linkedCheckout.path : undefined;
  const deleteBlocked = isCurrentBranch || (occupiedIndex >= 0 && detachWorktreePath === undefined);
  const logMatchesBranch =
    localBranch !== null &&
    log !== null &&
    log.target === localBranch.oid &&
    log.head === snapshot.head;
  const unmergedCommitCount = logMatchesBranch ? log.commits.length : 0;
  const hasMoreUnmerged = logMatchesBranch && log.more;
  const fallbackForceDelete =
    localBranch !== null &&
    forceDeleteFallback !== null &&
    forceDeleteFallback.ref === localBranch.name &&
    forceDeleteFallback.oid === localBranch.oid;
  const requiresForceDelete = unmergedCommitCount > 0 || fallbackForceDelete;
  const waitingForBranchLog =
    localBranch !== null && logError === null && (pending || !logMatchesBranch);
  const activeDelete =
    localBranch === null || deleteBlocked
      ? null
      : deleteCandidate !== null &&
          deleteCandidate.branch.name === localBranch.name &&
          deleteCandidate.branch.oid === localBranch.oid &&
          deleteCandidate.detachWorktreePath === detachWorktreePath &&
          deleteCandidate.force === requiresForceDelete
        ? deleteCandidate
        : fallbackForceDelete
          ? { branch: localBranch, detachWorktreePath, force: true }
          : null;
  const confirming = activeDelete !== null;
  function selectBranch(branch: string | undefined) {
    setDeleteCandidate(null);
    onDismissForceDeleteFallback();
    onRef(branch);
  }
  const target = log?.target;
  const mergeLabel = fetchable ? copy.fetchMerge : copy.merge;
  const refsAt = new Map<string, string[]>();
  for (const branch of snapshot.refs) {
    const labels = refsAt.get(branch.oid) ?? [];
    labels.push(branchName(branch.name));
    refsAt.set(branch.oid, labels);
  }
  const date = new Intl.DateTimeFormat(copy.locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <section className={nodeCard} aria-label={copy.history}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <SectionTitle icon={HistoryIcon} detail={viewingRef ? copy.incoming : copy.log}>
          {copy.history}
        </SectionTitle>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {remote && source && (
            <Button
              size="sm-pill"
              variant="outline"
              disabled={!canFetch || unconfiguredRemote}
              onClick={() => onFetch(source.name)}
            >
              <RotateCwIcon />
              {copy.fetchBranch}
            </Button>
          )}
          {viewingRef && target && (
            <Button
              variant="outline"
              size="sm-pill"
              disabled={
                !canMerge ||
                hasStagedChanges ||
                pending ||
                snapshot.head !== log.head ||
                source?.oid !== target ||
                (!fetchable && log.commits.length === 0)
              }
              onClick={() => onMerge(viewingRef, target)}
            >
              {fetchable ? <ArrowDownToLineIcon /> : <PullRequestGlyph.merged />}
              {mergeLabel}
            </Button>
          )}
          {localBranch && (
            <Button
              variant="destructive-outline"
              size="sm-pill"
              disabled={!canDelete || deleteBlocked || waitingForBranchLog}
              aria-expanded={confirming}
              aria-controls={deletePromptId}
              onClick={() => {
                if (confirming) {
                  setDeleteCandidate(null);
                  onDismissForceDeleteFallback();
                } else {
                  setDeleteCandidate({
                    branch: localBranch,
                    detachWorktreePath,
                    force: requiresForceDelete,
                  });
                }
              }}
            >
              <Trash2Icon />
              {copy.deleteBranch}
            </Button>
          )}
        </div>
      </div>
      {mergeNotice && <div className="mt-2">{mergeNotice}</div>}
      {unconfiguredRemote && (
        <p className="mt-2 text-xs text-muted-foreground">{copy.unconfiguredRemote}</p>
      )}
      {viewingRef && hasStagedChanges && !snapshot.mergeHead && (
        <p className="mt-2 text-xs text-muted-foreground">{copy.unstageBeforeMerge}</p>
      )}
      {deleteBlocked && (
        <p className="mt-2 text-xs text-muted-foreground">
          {linkedCheckout && !isCurrentBranch
            ? copy.cleanWorktreeBeforeDelete
            : copy.branchOccupied}
        </p>
      )}
      {activeDelete !== null && (
        <div
          id={deletePromptId}
          className="mt-3 rounded-xl border border-destructive/30 bg-destructive/5 p-2.5 text-xs wrap-anywhere"
        >
          <p className="font-medium">
            {copy.deleteBranchQuestion(branchName(activeDelete.branch.name))}
          </p>
          <p className="mt-1 text-muted-foreground">{copy.deleteBranchDescription}</p>
          {activeDelete.force && (
            <p className="mt-1 font-medium text-destructive-foreground">
              {unmergedCommitCount > 0
                ? hasMoreUnmerged
                  ? copy.unmergedManyDeleteWarning
                  : copy.unmergedDeleteWarning(unmergedCommitCount)
                : copy.forceDeleteRetryDescription}
            </p>
          )}
          {activeDelete.detachWorktreePath !== undefined && (
            <p className="mt-1 text-muted-foreground">
              {copy.detachWorktreeDescription(activeDelete.detachWorktreePath)}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setDeleteCandidate(null);
                onDismissForceDeleteFallback();
              }}
            >
              {copy.cancel}
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={!canDelete || deleteBlocked}
              onClick={() => {
                setDeleteCandidate(null);
                onDismissForceDeleteFallback();
                onDelete(activeDelete.branch, {
                  detachWorktreePath: activeDelete.detachWorktreePath,
                  force: activeDelete.force,
                });
              }}
            >
              {activeDelete.force ? copy.forceDeleteBranch : copy.confirmDeletion}
            </Button>
          </div>
        </div>
      )}
      <div
        data-git-panel-history
        className="mt-3 overflow-hidden rounded-xl border border-border/75"
      >
        <nav
          aria-label={`${copy.local} / ${copy.remote}`}
          className="max-h-72 min-w-0 overflow-auto overscroll-contain border-e bg-muted/38 p-1.5"
        >
          {!snapshot.refs.some((branch) => branch.name === checkedOut) && (
            <Button
              variant="ghost-muted"
              size="compact"
              className="w-full min-w-0 justify-start"
              aria-current={!viewingRef}
              onClick={() => selectBranch(undefined)}
            >
              <GitBranchIcon />
              <span className="truncate">{snapshot.branch ?? copy.detached}</span>
            </Button>
          )}
          {(["refs/heads/", "refs/remotes/"] as const).map((prefix) => {
            const refs = snapshot.refs.filter((branch) => branch.name.startsWith(prefix));
            if (refs.length === 0) return null;
            return (
              <div className="mb-2 last:mb-0" key={prefix}>
                <h4 className="mb-1 px-1.5 text-3xs font-medium text-muted-foreground">
                  {prefix === "refs/heads/" ? copy.local : copy.remote}
                </h4>
                {refs.map((branch) => {
                  const hasTrack = (branch.ahead ?? 0) > 0 || (branch.behind ?? 0) > 0;
                  return (
                    <Button
                      key={branch.name}
                      size="compact"
                      variant={branch.name === selected ? "secondary" : "ghost-muted"}
                      className="w-full min-w-0 justify-start"
                      aria-current={branch.name === selected}
                      aria-label={branchName(branch.name)}
                      onClick={() =>
                        selectBranch(branch.name === checkedOut ? undefined : branch.name)
                      }
                    >
                      <GitBranchIcon />
                      <span className="min-w-0 truncate font-mono text-2xs">
                        {branchName(branch.name)}
                      </span>
                      {hasTrack && (
                        <BranchTrackArrows
                          ahead={branch.ahead}
                          behind={branch.behind}
                          copy={copy}
                          className="ms-auto"
                        />
                      )}
                      {branch.name === checkedOut && (
                        <span
                          className={cn(
                            "shrink-0 rounded-full bg-(--git-panel-signal) size-1.5",
                            !hasTrack && "ms-auto",
                          )}
                          aria-label={copy.current}
                        />
                      )}
                    </Button>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="min-w-0">
          <div className="border-b bg-muted/25 px-2.5 py-1.5">
            <h4 className="font-mono text-xs font-medium wrap-anywhere">
              {viewingRef ? branchName(viewingRef) : (snapshot.branch ?? "HEAD")}
            </h4>
          </div>
          <div className="max-h-64 overflow-y-auto overscroll-contain p-1.5">
            {logError ? (
              <p className="p-2 text-xs wrap-anywhere text-destructive-foreground" role="alert">
                {logError}
              </p>
            ) : !log || log.commits.length === 0 ? (
              <p className="p-2 text-xs text-muted-foreground">
                {pending
                  ? copy.loading
                  : fetchable
                    ? copy.noCachedIncoming
                    : viewingRef
                      ? copy.noIncoming
                      : copy.noLog}
              </p>
            ) : (
              <ol className="ms-1.5 space-y-1 border-s border-dotted border-(--git-panel-signal)/50 ps-2">
                {log.commits.map((commit) => {
                  const labels = refsAt.get(commit.oid) ?? [];
                  const isHead = snapshot.head === commit.oid;
                  const formattedDate = new Date(commit.date);
                  return (
                    <li key={commit.oid} className="relative min-w-0">
                      <span
                        className={cn(
                          "absolute top-3.5 -start-[12px] grid size-1.5 place-items-center rounded-full bg-(--git-panel-signal)",
                          isHead && "ring-2 ring-(--git-panel-signal)/30",
                        )}
                        aria-hidden
                      />
                      <Button
                        variant={commit.oid === selectionOid ? "secondary" : "ghost"}
                        size="sm-multiline"
                        className="h-auto w-full min-w-0 justify-start text-start"
                        aria-pressed={commit.oid === selectionOid}
                        onClick={() => onCommit(commit.oid)}
                      >
                        <span className="min-w-0 grow py-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            {commit.parents.length > 1 && <PullRequestGlyph.merged />}
                            <span className="truncate text-xs">
                              {commit.subject || commit.oid.slice(0, 8)}
                            </span>
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-3xs text-muted-foreground">
                            <span className="font-mono text-(--git-panel-signal)">
                              {commit.oid.slice(0, 8)}
                            </span>
                            <span className="max-w-full truncate">{commit.author}</span>
                            {Number.isFinite(formattedDate.valueOf()) && (
                              <time dateTime={commit.date}>{date.format(formattedDate)}</time>
                            )}
                            {isHead && (
                              <span className="rounded-full bg-foreground px-1.5 font-mono text-background">
                                HEAD
                              </span>
                            )}
                            {labels.slice(0, 2).map((label) => (
                              <span
                                key={label}
                                className="max-w-32 truncate rounded-full bg-muted px-1.5 font-mono"
                              >
                                {label}
                              </span>
                            ))}
                            {labels.length > 2 && <span>+{labels.length - 2}</span>}
                          </span>
                        </span>
                      </Button>
                    </li>
                  );
                })}
              </ol>
            )}
            {log?.more && (
              <p className="px-2 py-1 text-2xs text-muted-foreground">{copy.moreLog}</p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
