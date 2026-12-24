import { RegistryContext } from "@effect/atom-react";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GitPanelApplyInput,
  GitPanelSnapshot,
  GitPanelTarget,
} from "@t3tools/contracts/gitCommitPanel";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownLeftIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  LayersIcon,
  RotateCwIcon,
} from "lucide-react";
import { useContext, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { DialogDescription, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { GitRemoteAuthDialog } from "../../components/git/GitRemoteAuthDialog";
import { extractGitCommandErrorFromCause } from "../../components/git/gitRemoteAuthHelpers";
import {
  formatCredentialSaveNotice,
  useGitRemoteAuthController,
} from "../../components/git/useGitRemoteAuthController";
import { Textarea } from "../../components/ui/textarea";
import { gitEnvironment } from "../../state/git";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useGitPanelCopy, type GitPanelCopy } from "./copy";
import {
  BranchTrackArrows,
  DiffCard,
  FileGroups,
  nodeCard,
  SectionTitle,
  type DiffSelection,
} from "./GitPanelChanges";
import { GitPanelHistory } from "./GitPanelHistory";

export function GitPanelDialog({
  environmentId,
  cwd,
  threadId,
  worktreePath,
  onSelectWorktree,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId?: string | null;
  readonly worktreePath: string | undefined;
  readonly onSelectWorktree: (path: string | undefined) => void;
}) {
  const copy = useGitPanelCopy();
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const draftPath = worktreePath ?? cwd;
  const message = drafts[draftPath] ?? "";
  return (
    <DialogPopup
      data-git-panel-window
      className="flex min-w-0 flex-col overflow-hidden"
      bottomStickOnMobile={false}
    >
      <div className="shrink-0 border-b bg-card px-4 py-3 pe-12">
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription className="mt-0.5">{copy.description}</DialogDescription>
      </div>
      <GitPanelWorkspace
        key={draftPath}
        environmentId={environmentId}
        threadId={threadId ?? null}
        target={{ cwd, ...(worktreePath === undefined ? {} : { worktreePath }) }}
        message={message}
        onMessage={(value) => setDrafts((current) => ({ ...current, [draftPath]: value }))}
        onSelectWorktree={onSelectWorktree}
        copy={copy}
      />
    </DialogPopup>
  );
}

function Worktrees({
  snapshot,
  copy,
  busy,
  onSelect,
  onRefresh,
}: {
  readonly snapshot: GitPanelSnapshot;
  readonly copy: GitPanelCopy;
  readonly busy: boolean;
  readonly onSelect: (path: string) => void;
  readonly onRefresh: () => void;
}) {
  const localRefByBranch = new Map(
    snapshot.refs
      .filter((ref) => ref.name.startsWith("refs/heads/"))
      .map((ref) => [ref.name.slice("refs/heads/".length), ref] as const),
  );
  return (
    <section className={nodeCard} aria-label={copy.worktrees}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <SectionTitle icon={LayersIcon}>
          {copy.worktrees}{" "}
          <span className="font-mono text-xs text-muted-foreground">
            {snapshot.worktrees.length}
          </span>
        </SectionTitle>
        <Button variant="ghost-muted" size="sm" disabled={busy} onClick={onRefresh}>
          <RotateCwIcon />
          {copy.refresh}
        </Button>
      </div>
      <div className="mt-2.5 grid max-h-40 grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 overflow-y-auto overscroll-contain">
        {snapshot.worktrees.map((worktree, index) => {
          const track =
            worktree.branch === null ? undefined : localRefByBranch.get(worktree.branch);
          return (
            <Button
              key={worktree.path}
              variant={worktree.path === snapshot.path ? "secondary" : "outline"}
              size="sm-multiline"
              aria-pressed={worktree.path === snapshot.path}
              disabled={busy || worktree.changed === null}
              onClick={() => onSelect(worktree.path)}
              className="h-auto min-w-0 justify-start text-start"
            >
              <span className="min-w-0 grow py-1.5">
                <span className="flex min-w-0 justify-between gap-1 text-3xs text-muted-foreground">
                  <span>{index === 0 ? copy.main : copy.linked}</span>
                  <span className="shrink-0 tabular-nums">
                    {worktree.changed === null
                      ? copy.unavailable
                      : worktree.conflicts > 0
                        ? `${copy.conflict} ${worktree.conflicts}`
                        : copy.files(worktree.changed)}
                  </span>
                </span>
                <span className="flex min-w-0 items-center justify-between gap-1.5">
                  <span className="min-w-0 truncate font-mono text-xs font-semibold">
                    {worktree.changed === null
                      ? copy.unavailable
                      : (worktree.branch ?? copy.detached)}
                  </span>
                  {worktree.changed !== null && (
                    <BranchTrackArrows ahead={track?.ahead} behind={track?.behind} copy={copy} />
                  )}
                </span>
                <span className="block font-mono text-3xs wrap-anywhere text-muted-foreground">
                  {worktree.path}
                </span>
              </span>
            </Button>
          );
        })}
      </div>
    </section>
  );
}

function resolveFileSelection(
  snapshot: GitPanelSnapshot | null,
  selection: DiffSelection | null,
): DiffSelection | null {
  if (selection?.kind === "commit") return selection;
  const list = snapshot?.files ?? [];
  const match =
    selection &&
    (list.find((file) => file.path === selection.path && file.group === selection.group) ??
      list.find((file) => file.path === selection.path));
  const file = match || list[0];
  return file ? { kind: "file", path: file.path, group: file.group } : null;
}

function GitPanelWorkspace({
  environmentId,
  threadId,
  target,
  message,
  onMessage,
  onSelectWorktree,
  copy,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string | null;
  readonly target: GitPanelTarget;
  readonly message: string;
  readonly onMessage: (value: string) => void;
  readonly onSelectWorktree: (path: string | undefined) => void;
  readonly copy: GitPanelCopy;
}) {
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const [previewedBranch, setPreviewedBranch] = useState<string>();
  const [selection, setSelection] = useState<DiffSelection | null>(null);
  const [notified, setNotified] = useState<{
    kind: GitPanelApplyInput["action"]["kind"];
    text: string;
    error: boolean;
  } | null>(null);
  const [runningAction, setRunningAction] = useState<GitPanelApplyInput["action"]["kind"] | null>(
    null,
  );
  const [forceDeleteFallback, setForceDeleteFallback] = useState<{
    readonly ref: string;
    readonly oid: string;
  } | null>(null);
  const working = runningAction !== null;
  const [confirmAbort, setConfirmAbort] = useState(false);
  const workingRef = useRef(false);
  const selectionVersionRef = useRef(0);
  const pickedSelectionRef = useRef<DiffSelection | null>(null);
  const cancelPendingRefreshRef = useRef<(() => void) | null>(null);
  const remoteAuth = useGitRemoteAuthController({
    environmentId,
    cwd: target.worktreePath ?? target.cwd,
    threadId,
  });
  const applyCommand = useAtomCommand(gitEnvironment.panelApply, { reportFailure: false });
  const snapshotAtom = gitEnvironment.panelSnapshot({ environmentId, input: target });
  const snapshotQuery = useEnvironmentQuery(snapshotAtom);
  const snapshot = snapshotQuery.data;
  const selected = resolveFileSelection(snapshot, selection);
  const log = useEnvironmentQuery(
    snapshot === null
      ? null
      : gitEnvironment.panelLog({
          environmentId,
          input: { ...target, ...(previewedBranch === undefined ? {} : { ref: previewedBranch }) },
        }),
  );
  const diff = useEnvironmentQuery(
    selected === null
      ? null
      : gitEnvironment.panelDiff({
          environmentId,
          input: { ...target, selection: selected },
        }),
  );
  const busy = working || snapshotQuery.isPending;
  const writable =
    canWrite && !busy && snapshotQuery.error === null && snapshot?.otherOperation !== true;

  const bindWorkspace = (node: HTMLDivElement | null) => {
    if (node === null) return;
    return () => {
      cancelPendingRefreshRef.current?.();
    };
  };

  const pickSelection = (next: DiffSelection | null) => {
    selectionVersionRef.current += 1;
    pickedSelectionRef.current = next;
    setSelection(next);
  };

  const refresh = (override?: { readonly selection: DiffSelection | null }) => {
    cancelPendingRefreshRef.current?.();
    cancelPendingRefreshRef.current = null;
    log.refresh();
    const baseSelection = override ? override.selection : selected;
    const selectionVersion = selectionVersionRef.current;
    let active = true;
    let sawWaiting = false;
    const previous = registry.get(snapshotAtom);
    const cancel = () => {
      if (!active) return;
      active = false;
      unsubscribe();
      if (cancelPendingRefreshRef.current === cancel) {
        cancelPendingRefreshRef.current = null;
      }
    };
    const settle = (result: typeof previous) => {
      cancel();
      if (!AsyncResult.isSuccess(result)) return;
      const candidate =
        selectionVersionRef.current !== selectionVersion
          ? pickedSelectionRef.current
          : baseSelection;
      const nextSelected = resolveFileSelection(result.value, candidate);
      setSelection(nextSelected);
      if (nextSelected !== null) {
        registry.refresh(
          gitEnvironment.panelDiff({
            environmentId,
            input: { ...target, selection: nextSelected },
          }),
        );
      }
    };
    const unsubscribe = registry.subscribe(snapshotAtom, (result) => {
      if (!active) return;
      if (result.waiting) {
        sawWaiting = true;
        return;
      }
      if (sawWaiting || result !== previous) {
        settle(result);
      }
    });
    cancelPendingRefreshRef.current = cancel;
    snapshotQuery.refresh();
    const current = registry.get(snapshotAtom);
    if (active && !current.waiting && (sawWaiting || current !== previous)) {
      settle(current);
    }
  };

  async function run(action: GitPanelApplyInput["action"]) {
    if (!snapshot || !writable || workingRef.current) return;
    workingRef.current = true;
    setRunningAction(action.kind);
    setNotified(null);
    setForceDeleteFallback(null);
    setConfirmAbort(false);
    await applyCommand({
      environmentId,
      input: { ...target, indexVersion: snapshot.indexVersion, action },
    })
      .then((result) => {
        let selectionOverride: { readonly selection: DiffSelection | null } | undefined;
        if (AsyncResult.isFailure(result)) {
          const gitError = extractGitCommandErrorFromCause(result.cause);
          if (gitError?.remoteAuth) {
            const actionLabel =
              action.kind === "fetchBranch"
                ? copy.fetchBranch
                : action.kind === "merge"
                  ? copy.merge
                  : copy.push;
            const branchLabel =
              action.kind === "fetchBranch" || action.kind === "merge"
                ? action.ref
                : snapshot.branch;
            const opened = remoteAuth.openFromError({
              environmentId,
              cwd: target.worktreePath ?? target.cwd,
              operationLabel: actionLabel,
              branchLabel: branchLabel ?? null,
              gitError,
              onSucceeded: ({ outcome, credentialSaveStatus }) => {
                if (outcome._tag !== "panel") return;
                const panelOutcome = outcome.result.outcome;
                if (panelOutcome === "merged") {
                  setPreviewedBranch(undefined);
                }
                const baseText = copy[panelOutcome];
                const saveNotice = formatCredentialSaveNotice(credentialSaveStatus);
                setNotified({
                  kind: action.kind,
                  text: saveNotice ? `${baseText} (${saveNotice})` : baseText,
                  error: false,
                });
                refresh();
              },
            });
            if (opened) {
              refresh();
              return;
            }
          }
          const text = formatEnvironmentQueryError(result.cause, m);
          setNotified({
            kind: action.kind,
            text,
            error: true,
          });
          if (
            action.kind === "deleteBranch" &&
            action.force !== true &&
            (text.includes("not fully merged") || text.includes("must be merged"))
          ) {
            setForceDeleteFallback({ ref: action.ref, oid: action.target });
          }
        } else if (AsyncResult.isSuccess(result)) {
          const { outcome } = result.value;
          if (outcome === "committed") {
            onMessage("");
            setPreviewedBranch(undefined);
          } else if (outcome === "merged") {
            setPreviewedBranch(undefined);
          } else if (outcome === "branch_deleted" && action.kind === "deleteBranch") {
            setPreviewedBranch((current) => (current === action.ref ? undefined : current));
            pickSelection(null);
            selectionOverride = { selection: null };
          }
          setNotified({
            kind: action.kind,
            text: action.kind === "abortMerge" ? copy.aborted : copy[outcome],
            error: false,
          });
        }
        refresh(selectionOverride);
      })
      .finally(() => {
        workingRef.current = false;
        setRunningAction(null);
      });
  }

  const staged = snapshot?.files.filter((file) => file.group === "staged").length ?? 0;
  const conflicts = snapshot?.files.filter((file) => file.group === "conflict").length ?? 0;
  const merging = snapshot !== null && snapshot.mergeHead !== null;
  const mergedRef = snapshot?.refs.find((ref) => ref.oid === snapshot.mergeHead)?.name;
  const mergeSource =
    mergedRef?.replace(/^refs\/(?:heads|remotes)\//, "") ?? snapshot?.mergeHead?.slice(0, 8);
  const canCommit =
    writable &&
    snapshot !== null &&
    snapshot.branch !== null &&
    conflicts === 0 &&
    (staged > 0 || merging) &&
    message.trim().length > 0;
  const canPush =
    writable &&
    snapshot !== null &&
    snapshot.branch !== null &&
    snapshot.head !== null &&
    !merging &&
    conflicts === 0;
  const mergeNotice = (runningAction ?? notified?.kind) === "merge";
  const operationNotice = (working || notified) && (
    <p
      role={!working && notified?.error ? "alert" : "status"}
      className={
        notified?.error
          ? "rounded-lg border border-destructive/45 bg-card px-3 py-2 text-xs wrap-anywhere text-destructive-foreground"
          : "rounded-lg border bg-card px-3 py-2 text-xs wrap-anywhere"
      }
    >
      {working ? copy.pushing : notified?.text}
    </p>
  );
  return (
    <div
      ref={bindWorkspace}
      data-git-panel-dots
      data-git-panel-workspace
      aria-busy={working || undefined}
      className={
        snapshot
          ? "min-h-0 min-w-0 space-y-3 overflow-auto overscroll-contain bg-background/85 p-3 sm:p-4"
          : "p-4"
      }
    >
      {!snapshot ? (
        <section className={nodeCard}>
          <p role={snapshotQuery.error ? "alert" : "status"} className="text-sm wrap-anywhere">
            {snapshotQuery.error ?? copy.loading}
          </p>
          {snapshotQuery.error && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={snapshotQuery.refresh}>
                {copy.refresh}
              </Button>
              {target.worktreePath !== undefined && (
                <Button variant="outline" size="sm" onClick={() => onSelectWorktree(undefined)}>
                  {copy.main}
                </Button>
              )}
            </div>
          )}
        </section>
      ) : (
        <>
          <Worktrees
            snapshot={snapshot}
            copy={copy}
            busy={busy}
            onSelect={(path) => path !== snapshot.path && onSelectWorktree(path)}
            onRefresh={() => refresh()}
          />
          <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border border-border/70 bg-card px-3 py-2 shadow-xs">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
              <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 truncate font-mono font-medium">
                {snapshot.branch ?? copy.detached}
              </span>
              <span className="max-w-48 truncate rounded-full bg-muted px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                {snapshot.upstream ?? copy.noUpstream}
              </span>
              {snapshot.upstream && (
                <div className="flex gap-1.5 rounded-full bg-muted px-2 py-0.5 text-2xs tabular-nums text-muted-foreground">
                  <span
                    className={
                      snapshot.behind > 0
                        ? "flex items-center gap-0.5 font-medium text-info-foreground"
                        : "flex items-center gap-0.5"
                    }
                  >
                    <ArrowDownLeftIcon className="size-3" aria-hidden />
                    {copy.behind(snapshot.behind)}
                  </span>
                  <span
                    className={
                      snapshot.ahead > 0
                        ? "flex items-center gap-0.5 font-medium text-success-foreground"
                        : "flex items-center gap-0.5"
                    }
                  >
                    <ArrowUpRightIcon className="size-3" aria-hidden />
                    {copy.ahead(snapshot.ahead)}
                  </span>
                </div>
              )}
            </div>
            <Button
              size="sm-pill"
              variant="outline"
              disabled={!canPush}
              onClick={() => void run({ kind: "push" })}
            >
              <ArrowUpIcon />
              {copy.push}
            </Button>
          </div>
          {merging && (
            <div className="rounded-xl border border-warning/40 bg-warning-surface p-3 text-xs text-warning-foreground">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 font-semibold">
                  <AlertTriangleIcon className="size-4 shrink-0" aria-hidden />
                  {conflicts > 0 ? `${copy.conflict} · ${copy.files(conflicts)}` : copy.activeMerge}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {confirmAbort && (
                    <Button size="xs" variant="ghost" onClick={() => setConfirmAbort(false)}>
                      {copy.cancel}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="warning-outline"
                    disabled={!writable}
                    onClick={() =>
                      confirmAbort ? void run({ kind: "abortMerge" }) : setConfirmAbort(true)
                    }
                  >
                    {confirmAbort ? copy.confirm : copy.abort}
                  </Button>
                </div>
              </div>
              <p className="mt-1.5 font-mono wrap-anywhere">
                {mergeSource} → {snapshot.branch ?? "HEAD"}
              </p>
              <p className="mt-1">
                {confirmAbort
                  ? copy.confirmAbort
                  : conflicts > 0
                    ? copy.fixConflicts
                    : copy.mergeReady}
              </p>
            </div>
          )}
          {(!canWrite || snapshot.otherOperation) && (
            <p className="rounded-lg border bg-card px-3 py-2 text-xs text-muted-foreground">
              {!canWrite ? copy.readOnly : copy.otherOperation}
            </p>
          )}
          {snapshotQuery.error && (
            <p
              className="rounded-lg border border-destructive/45 bg-card px-3 py-2 text-xs wrap-anywhere text-destructive-foreground"
              role="alert"
            >
              {snapshotQuery.error}
            </p>
          )}
          {!mergeNotice && operationNotice}
          <div data-git-panel-workbench>
            <section className={nodeCard} aria-label={copy.changes}>
              <FileGroups
                copy={copy}
                files={snapshot.files}
                selected={selected}
                disabled={!writable}
                onPick={pickSelection}
                onStage={(kind, paths) => void run({ kind, paths })}
              />
              <form
                className="mt-3 min-w-0 space-y-2 border-t border-border/70 pt-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canCommit) void run({ kind: "commit", message: message.trim() });
                }}
              >
                <label className="block text-xs font-semibold">
                  <span className="mb-1.5 block">{copy.message}</span>
                  <Textarea
                    size="sm"
                    placeholder={copy.placeholder}
                    rows={3}
                    value={message}
                    maxLength={10000}
                    disabled={!canWrite || working}
                    onChange={(event) => onMessage(event.currentTarget.value)}
                  />
                </label>
                <p className="truncate rounded-full bg-muted px-2 py-1 font-mono text-3xs text-muted-foreground">
                  {snapshot.branch ?? copy.detached}
                </p>
                <Button type="submit" size="sm" className="w-full min-w-0" disabled={!canCommit}>
                  <GitCommitHorizontalIcon />
                  {merging ? copy.finishMerge : copy.commit(staged)}
                </Button>
              </form>
            </section>
            <div className="min-w-0 space-y-3">
              <DiffCard
                copy={copy}
                selected={selected}
                diff={diff.data}
                error={diff.error}
                pending={diff.isPending}
              />
              <GitPanelHistory
                copy={copy}
                snapshot={snapshot}
                log={log.data}
                logError={log.error}
                pending={log.isPending}
                viewingRef={previewedBranch}
                selectionOid={selected?.kind === "commit" ? selected.oid : null}
                canMerge={
                  writable && !!snapshot.head && !!snapshot.branch && !merging && conflicts === 0
                }
                hasStagedChanges={staged > 0}
                mergeNotice={mergeNotice ? operationNotice : null}
                canFetch={writable}
                canDelete={writable && !merging}
                forceDeleteFallback={forceDeleteFallback}
                onDismissForceDeleteFallback={() => setForceDeleteFallback(null)}
                onRef={(branch) => {
                  if (branch !== previewedBranch) {
                    setNotified(null);
                    setForceDeleteFallback(null);
                  }
                  setPreviewedBranch(branch);
                }}
                onCommit={(oid) => pickSelection({ kind: "commit", oid })}
                onFetch={(ref) => void run({ kind: "fetchBranch", ref })}
                onMerge={(ref, target) => void run({ kind: "merge", ref, target })}
                onDelete={({ name, oid }, { detachWorktreePath, force }) =>
                  void run({
                    kind: "deleteBranch",
                    ref: name,
                    target: oid,
                    ...(detachWorktreePath === undefined ? {} : { detachWorktreePath }),
                    ...(force ? { force: true } : {}),
                  })
                }
              />
            </div>
          </div>
        </>
      )}
      <GitRemoteAuthDialog
        canWriteSettings={remoteAuth.canWriteSettings}
        canWriteSourceControl={remoteAuth.canWriteSourceControl}
        isSubmitting={remoteAuth.isSubmitting}
        isTransportConfidential={remoteAuth.isTransportConfidential}
        onCancel={remoteAuth.cancelAndClose}
        onRetryWithoutCredentials={() =>
          remoteAuth.submitResume({ mode: "retry_without_credentials" })
        }
        onSubmitCredentials={(input) => remoteAuth.submitResume({ mode: "credentials", ...input })}
        onSwitchAccount={remoteAuth.switchAccount}
        session={remoteAuth.activeSession}
        supportsResume={remoteAuth.supportsResume}
      />
    </div>
  );
}
