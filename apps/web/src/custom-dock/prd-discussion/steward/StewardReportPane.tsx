import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocale } from "gt-react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Info,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { cn } from "../../../lib/utils";
import { gitEnvironment } from "../../../state/git";
import { useEnvironmentQuery } from "../../../state/query";
import { reviewEnvironment } from "../../../state/review";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vcsEnvironment } from "../../../state/vcs";
import { useDockCopy } from "../../host/panelContext";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type { StewardDeliveredFile, StewardReportViewPayload } from "./stewardSchemas";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardReportPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly reportView: StewardReportViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
  readonly onSignoffSubmittingChange?: ((submitting: boolean) => void) | undefined;
}

type FileFilterKind = "all" | "production" | "test";

interface ParsedDiffLine {
  readonly id: string;
  readonly kind: "hunk" | "added" | "removed" | "meta" | "context";
  readonly text: string;
}

const REPORT_MICRO_COPY = {
  zh: {
    baseFallback: "基线分支",
    catProd: "生产",
    catTest: "测试",
    catConfig: "配置",
  },
  en: {
    baseFallback: "base",
    catProd: "prod",
    catTest: "test",
    catConfig: "config",
  },
} as const;

function extractFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem.trim() !== "") return problem;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return String(failure);
}

function inferFileCategory(path: string): StewardDeliveredFile["category"] {
  const lower = path.toLowerCase();
  if (
    /(?:^|\/)(?:__tests__|tests?|spec)\//i.test(lower) ||
    /\.(?:test|spec|browser\.test|e2e)\.[cm]?[jt]sx?$/i.test(lower)
  ) {
    return "test";
  }
  if (
    /\.(?:json|ya?ml|toml|ini|lock|md|txt|env|config\.[cm]?[jt]s)$/i.test(lower) ||
    /(?:^|\/)(?:package\.json|tsconfig|vite\.config|oxlint)/i.test(lower)
  ) {
    return "config";
  }
  return "production";
}

function headShaMatches(
  actualHead: string | null | undefined,
  expectedSha: string | null,
): boolean {
  if (!actualHead || !expectedSha) return false;
  const actual = actualHead.trim().toLowerCase();
  const expected = expectedSha.trim().toLowerCase();
  if (actual === "" || expected === "") return false;
  return actual === expected || actual.startsWith(expected) || expected.startsWith(actual);
}

function parseUnifiedDiffLines(rawPatch: string): ReadonlyArray<ParsedDiffLine> {
  if (rawPatch.trim() === "") return [];
  const rawLines = rawPatch.split("\n");
  const parsed: Array<ParsedDiffLine> = [];
  let lineCounter = 0;
  for (const line of rawLines) {
    lineCounter += 1;
    let kind: ParsedDiffLine["kind"] = "context";
    if (line.startsWith("@@")) {
      kind = "hunk";
    } else if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("rename from") ||
      line.startsWith("rename to")
    ) {
      kind = "meta";
    } else if (line.startsWith("+")) {
      kind = "added";
    } else if (line.startsWith("-")) {
      kind = "removed";
    }
    parsed.push({
      id: `d-${lineCounter}-${kind}`,
      kind,
      text: line,
    });
  }
  return parsed;
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return Promise.resolve(false);
  }
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
}

function keyDeduplicatedList(items: ReadonlyArray<string>): ReadonlyArray<{
  readonly key: string;
  readonly text: string;
}> {
  const seen = new Map<string, number>();
  return items.map((text) => {
    const count = (seen.get(text) ?? 0) + 1;
    seen.set(text, count);
    return { key: `${text}#${count}`, text };
  });
}

export function StewardReportPane({
  environmentId,
  reportView,
  activeGate,
  onOpenThread,
  onSignoffSubmittingChange,
}: StewardReportPaneProps) {
  const copy = useDockCopy();
  const locale = useLocale();
  const isZh = locale.split("-")[0] === "zh";
  const micro = REPORT_MICRO_COPY[isZh ? "zh" : "en"];
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward signoff answer",
    reportFailure: false,
  });

  const scopeKey = `${activeGate?.question.runId ?? "none"}:${reportView?.branch ?? "none"}`;
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [showFiles, setShowFiles] = useState(false);
  const [fileFilter, setFileFilter] = useState<FileFilterKind>("all");
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<"diff" | "merge" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setShowFiles(false);
    setFileFilter("all");
    setExpandedFilePath(null);
    setCopiedKind(null);
    setBusy(false);
    setError(null);
  }

  const effectiveBaseRef =
    reportView?.baseRef ??
    reportView?.executionPlan?.baseRef ??
    (activeGate?.kind === "signoff" ? activeGate.data?.baseRef : undefined) ??
    null;
  const effectiveSealedSha =
    reportView?.deliveredSha ??
    reportView?.commitSha ??
    (activeGate?.kind === "signoff" ? activeGate.data?.commitSha : undefined) ??
    null;
  const effectiveBaseCommitSha =
    reportView?.baseCommitSha ??
    reportView?.executionPlan?.baseCommitSha ??
    (activeGate?.kind === "signoff" ? activeGate.data?.baseCommitSha : undefined) ??
    null;
  const effectiveAuditMode =
    reportView?.auditMode ??
    reportView?.executionPlan?.auditMode ??
    (activeGate?.kind === "signoff" ? activeGate.data?.auditMode : undefined) ??
    null;
  const worktreePath = reportView?.worktreePath ?? null;

  const hasDeliveredFiles =
    reportView?.deliveredFiles !== undefined && reportView.deliveredFiles.length > 0;
  const allFiles: ReadonlyArray<StewardDeliveredFile> =
    reportView === null
      ? []
      : hasDeliveredFiles
        ? reportView.deliveredFiles!
        : reportView.changedFiles.map((filePath) => ({
            path: filePath,
            status: "M",
            additions: 0,
            deletions: 0,
            category: inferFileCategory(filePath),
          }));

  const canCheckLiveWorktree =
    showFiles &&
    environmentId !== null &&
    worktreePath !== null &&
    worktreePath.trim() !== "" &&
    effectiveBaseCommitSha !== null &&
    effectiveBaseCommitSha.trim() !== "" &&
    effectiveSealedSha !== null &&
    effectiveSealedSha.trim() !== "";

  const worktreeStatusQuery = useEnvironmentQuery(
    canCheckLiveWorktree && environmentId !== null && worktreePath !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: worktreePath } })
      : null,
  );
  const worktreeHeadQuery = useEnvironmentQuery(
    canCheckLiveWorktree && environmentId !== null && worktreePath !== null
      ? gitEnvironment.panelLog({ environmentId, input: { cwd: worktreePath } })
      : null,
  );

  const statusDrifted =
    worktreeStatusQuery.data !== null &&
    (!worktreeStatusQuery.data.isRepo || worktreeStatusQuery.data.hasWorkingTreeChanges);
  const headDrifted =
    worktreeHeadQuery.data !== null &&
    (worktreeHeadQuery.data.head === null ||
      !headShaMatches(worktreeHeadQuery.data.head, effectiveSealedSha));
  const checkError = worktreeStatusQuery.error !== null || worktreeHeadQuery.error !== null;

  const isVerifiedCleanHead =
    canCheckLiveWorktree &&
    !statusDrifted &&
    !headDrifted &&
    !checkError &&
    worktreeStatusQuery.data !== null &&
    worktreeStatusQuery.data.isRepo === true &&
    worktreeStatusQuery.data.hasWorkingTreeChanges === false &&
    worktreeHeadQuery.data !== null &&
    headShaMatches(worktreeHeadQuery.data.head, effectiveSealedSha);

  const shouldLoadPreview =
    isVerifiedCleanHead &&
    expandedFilePath !== null &&
    environmentId !== null &&
    worktreePath !== null &&
    effectiveBaseCommitSha !== null;

  const diffPreviewQuery = useEnvironmentQuery(
    shouldLoadPreview
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: {
            cwd: worktreePath,
            baseRef: effectiveBaseCommitSha,
            sourceKind: "branch-range",
            metadataOnly: true,
          },
        })
      : null,
  );

  const branchRangeSource =
    diffPreviewQuery.data?.sources.find((source) => source.kind === "branch-range") ?? null;
  const previewBranchDrifted =
    branchRangeSource !== null &&
    branchRangeSource.headRef !== null &&
    branchRangeSource.headRef !== "HEAD" &&
    reportView !== null &&
    branchRangeSource.headRef !== reportView.branch;

  const expandedFile =
    expandedFilePath !== null ? (allFiles.find((f) => f.path === expandedFilePath) ?? null) : null;
  const matchedSourceFile =
    expandedFile !== null
      ? (branchRangeSource?.files?.find((f) => f.path === expandedFile.path) ?? null)
      : null;

  const shouldLoadFilePatch =
    shouldLoadPreview &&
    !previewBranchDrifted &&
    branchRangeSource !== null &&
    expandedFile !== null &&
    expandedFile.binary !== true;

  const filePatchQuery = useEnvironmentQuery(
    shouldLoadFilePatch &&
      environmentId !== null &&
      worktreePath !== null &&
      effectiveBaseCommitSha !== null &&
      expandedFile !== null &&
      branchRangeSource !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: {
            cwd: worktreePath,
            baseRef: effectiveBaseCommitSha,
            ...(branchRangeSource.mergeBase ? { mergeBase: branchRangeSource.mergeBase } : {}),
            sourceKind: "branch-range",
            file: {
              path: expandedFile.path,
              previousPath: matchedSourceFile?.previousPath ?? expandedFile.previousPath ?? null,
              sourceKind: "branch-range",
              ...(matchedSourceFile?.changeType
                ? { changeType: matchedSourceFile.changeType }
                : {}),
            },
          },
        })
      : null,
  );

  const isDrifted = statusDrifted || headDrifted || previewBranchDrifted;
  const isWaitingForVerification =
    canCheckLiveWorktree && (worktreeStatusQuery.isPending || worktreeHeadQuery.isPending);
  const isCheckingOrLoadingDiff =
    canCheckLiveWorktree &&
    !isDrifted &&
    !checkError &&
    (isWaitingForVerification ||
      (shouldLoadPreview &&
        (diffPreviewQuery.isPending || (shouldLoadFilePatch && filePatchQuery.isPending))));
  const patchSource =
    filePatchQuery.data?.sources.find((source) => source.kind === "branch-range") ?? null;
  const patchBranchDrifted =
    patchSource !== null &&
    patchSource.headRef !== null &&
    patchSource.headRef !== "HEAD" &&
    reportView !== null &&
    patchSource.headRef !== reportView.branch;
  const isEffectiveDrifted = isDrifted || patchBranchDrifted;
  const isPatchTruncated = Boolean(branchRangeSource?.truncated || patchSource?.truncated);
  const isDiffUnavailable =
    !canCheckLiveWorktree ||
    checkError ||
    diffPreviewQuery.error !== null ||
    filePatchQuery.error !== null ||
    (!isWaitingForVerification && !isEffectiveDrifted && !isVerifiedCleanHead) ||
    (shouldLoadPreview && !diffPreviewQuery.isPending && branchRangeSource === null) ||
    (shouldLoadFilePatch && !filePatchQuery.isPending && patchSource === null);

  const parsedDiffLines =
    !isEffectiveDrifted && !isDiffUnavailable && patchSource !== null
      ? parseUnifiedDiffLines(patchSource.diff)
      : [];

  const handleSignoff = async (
    choice: "accept_pr" | "accept_local" | "cancel" | "confirm_deliver" | "abort",
  ) => {
    if (busy || environmentId === null || activeGate?.kind !== "signoff" || !canAnswer) return;
    setBusy(true);
    setError(null);
    onSignoffSubmittingChange?.(true);
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      onSignoffSubmittingChange?.(false);
      if (!isAtomCommandInterrupted(result)) {
        setError(extractFailure(result));
      }
    }
  };

  const lateInterjections =
    activeGate?.kind === "signoff" ? (activeGate.data?.lateInterjections ?? []) : [];
  const keyedLateInterjections = keyDeduplicatedList(lateInterjections);

  const advisoryNotes =
    reportView?.advisoryNotes && reportView.advisoryNotes.length > 0
      ? reportView.advisoryNotes
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.advisoryNotes ?? [])
        : [];
  const keyedAdvisoryNotes = keyDeduplicatedList(advisoryNotes);

  const prodCount = allFiles.filter((f) => f.category === "production").length;
  const testCount = allFiles.filter((f) => f.category === "test").length;
  const filteredFiles =
    fileFilter === "all" ? allFiles : allFiles.filter((f) => f.category === fileFilter);

  const gitDiffCommand =
    effectiveBaseCommitSha && effectiveSealedSha
      ? `git diff ${effectiveBaseCommitSha}..${effectiveSealedSha}`
      : effectiveBaseRef && reportView
        ? `git diff ${effectiveBaseRef}..${reportView.branch}`
        : reportView
          ? `git diff ${reportView.branch}`
          : "";
  const gitMergeCommand = reportView ? `git merge --ff-only ${reportView.branch}` : "";

  const handleCopyCommand = async (kind: "diff" | "merge", cmd: string) => {
    if (cmd === "") return;
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedKind(kind);
    }
  };

  return (
    <section data-steward-report-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      {reportView === null ? (
        <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">
          {copy.stewardReportWaitingAssemble}
        </div>
      ) : (
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-base font-semibold text-foreground">
              {reportView.delivered ? copy.stewardReportDeliveredKicker : copy.stewardReportKicker}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {effectiveAuditMode === "self_degraded" && (
                <Badge variant="warning" data-steward-self-degraded-badge="">
                  {copy.stewardReportSelfDegradedBadge}
                </Badge>
              )}
              <Badge variant="success">
                {reportView.delivered
                  ? copy.stewardReportDeliveredPill
                  : copy.stewardReportGreenPill}
              </Badge>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {reportView.trustCards.map((card) => (
              <div
                key={card.key}
                data-steward-trust-card={card.key}
                className="flex flex-col gap-1.5 rounded-xl border border-border bg-background p-3.5"
              >
                <span className="text-xs text-muted-foreground">{card.label}</span>
                <span className="text-sm font-bold text-success-foreground">
                  {card.statusLabel}
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">{card.detail}</span>
              </div>
            ))}
          </div>

          {reportView.highlights.length > 0 && (
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold text-muted-foreground">
                {copy.stewardReportHighlightsLabel}
              </span>
              {reportView.highlights.map((text) => (
                <div
                  key={text}
                  className="flex items-start gap-2.5 rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm text-foreground"
                >
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-foreground" />
                  <span>{text}</span>
                </div>
              ))}
            </div>
          )}

          {keyedAdvisoryNotes.length > 0 && (
            <div
              data-steward-advisory-notes=""
              className="flex flex-col gap-2 rounded-xl border border-info/35 bg-info/8 p-3.5 text-sm"
            >
              <div className="flex items-center gap-1.5 font-semibold text-info-foreground">
                <Info className="size-4 shrink-0" />
                <span>
                  {copy.stewardReportAdvisoryTitle.replace(
                    "{count}",
                    String(keyedAdvisoryNotes.length),
                  )}
                </span>
              </div>
              <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
                {keyedAdvisoryNotes.map((item) => (
                  <p key={item.key}>{item.text}</p>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <GitBranch className="size-4" />
                <span>{copy.stewardReportBranchLabel}:</span>
                <span data-steward-report-lineage="" className="font-mono text-foreground">
                  {effectiveBaseRef
                    ? copy.stewardBaseBranchLineage
                        .replace("{base}", effectiveBaseRef)
                        .replace("{branch}", reportView.branch)
                    : reportView.branch}
                </span>
              </div>
              {effectiveSealedSha !== null && (
                <Badge size="sm" variant="outline" data-steward-report-sha="">
                  <span className="font-mono">{effectiveSealedSha.slice(0, 7)}</span>
                </Badge>
              )}
            </div>

            {allFiles.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-toggle-files=""
                onClick={() => setShowFiles((prev) => !prev)}
              >
                <FileCode2 className="size-3.5" />
                {showFiles
                  ? copy.stewardReportHideFilesBtn
                  : copy.stewardReportChangedFilesBtn.replace("{count}", String(allFiles.length))}
              </Button>
            )}
          </div>

          {showFiles && allFiles.length > 0 && !hasDeliveredFiles && (
            <ul className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-background p-3 font-mono text-xs text-muted-foreground">
              {allFiles.map((file) => (
                <li key={file.path} className="truncate">
                  {file.path}
                </li>
              ))}
            </ul>
          )}

          {showFiles && allFiles.length > 0 && hasDeliveredFiles && (
            <div
              data-steward-delivered-files-panel=""
              className="flex flex-col gap-3 rounded-xl border border-border bg-background p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant={fileFilter === "all" ? "secondary" : "ghost"}
                    data-steward-file-filter="all"
                    onClick={() => setFileFilter("all")}
                  >
                    {copy.stewardReportFilterAll.replace("{count}", String(allFiles.length))}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={fileFilter === "production" ? "secondary" : "ghost"}
                    data-steward-file-filter="production"
                    onClick={() => setFileFilter("production")}
                  >
                    {copy.stewardReportFilterProd.replace("{count}", String(prodCount))}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={fileFilter === "test" ? "secondary" : "ghost"}
                    data-steward-file-filter="test"
                    onClick={() => setFileFilter("test")}
                  >
                    {copy.stewardReportFilterTest.replace("{count}", String(testCount))}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {gitDiffCommand !== "" && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-steward-copy-diff=""
                      onClick={() => void handleCopyCommand("diff", gitDiffCommand)}
                    >
                      {copiedKind === "diff" ? (
                        <Check className="size-3" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      {copiedKind === "diff"
                        ? copy.stewardReportCopiedBtn
                        : copy.stewardReportCopyDiffBtn}
                    </Button>
                  )}
                  {gitMergeCommand !== "" && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-steward-copy-merge=""
                      onClick={() => void handleCopyCommand("merge", gitMergeCommand)}
                    >
                      {copiedKind === "merge" ? (
                        <Check className="size-3" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      {copiedKind === "merge"
                        ? copy.stewardReportCopiedBtn
                        : copy.stewardReportCopyMergeBtn}
                    </Button>
                  )}
                </div>
              </div>

              {isEffectiveDrifted && (
                <div
                  role="status"
                  data-steward-diff-drifted=""
                  className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {copy.stewardReportDiffDriftedNotice.replace(
                      "{sha}",
                      (effectiveSealedSha ?? "").slice(0, 7),
                    )}
                  </span>
                </div>
              )}

              {!isEffectiveDrifted && isDiffUnavailable && (
                <div
                  role="status"
                  data-steward-diff-unavailable=""
                  className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                >
                  <Info className="mt-0.5 size-3.5 shrink-0" />
                  <span>{copy.stewardReportDiffUnavailableNotice}</span>
                </div>
              )}

              <div className="flex max-h-96 flex-col gap-1.5 overflow-y-auto">
                {filteredFiles.map((file) => {
                  const isExpanded = expandedFilePath === file.path;
                  const categoryLabel =
                    file.category === "production"
                      ? micro.catProd
                      : file.category === "test"
                        ? micro.catTest
                        : micro.catConfig;
                  return (
                    <div
                      key={file.path}
                      data-steward-delivered-file={file.path}
                      className="overflow-hidden rounded-lg border border-border bg-card"
                    >
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedFilePath(isExpanded ? null : file.path)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-muted/40"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          {isExpanded ? (
                            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <Badge size="sm" variant="outline">
                            <span className="font-mono">{file.status}</span>
                          </Badge>
                          <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                            {file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge size="sm" variant="secondary">
                            {categoryLabel}
                          </Badge>
                          <span className="font-mono tabular-nums text-success-foreground">
                            +{file.additions}
                          </span>
                          <span className="font-mono tabular-nums text-destructive">
                            -{file.deletions}
                          </span>
                        </div>
                      </button>

                      {isExpanded && (
                        <div className="border-t border-border bg-muted/20 p-2.5">
                          {isEffectiveDrifted ? (
                            <p className="text-xs text-warning-foreground">
                              {copy.stewardReportDiffDriftedNotice.replace(
                                "{sha}",
                                (effectiveSealedSha ?? "").slice(0, 7),
                              )}
                            </p>
                          ) : isDiffUnavailable ? (
                            <p className="text-xs text-muted-foreground">
                              {copy.stewardReportDiffUnavailableNotice}
                            </p>
                          ) : isCheckingOrLoadingDiff ? (
                            <p className="text-xs text-muted-foreground">
                              {copy.stewardReportDiffLoading}
                            </p>
                          ) : file.binary === true || parsedDiffLines.length === 0 ? (
                            <p className="text-xs text-muted-foreground">
                              {copy.stewardReportDiffEmpty}
                            </p>
                          ) : (
                            <div className="flex flex-col gap-1.5">
                              {isPatchTruncated && (
                                <p
                                  data-steward-diff-truncated=""
                                  className="text-xs text-warning-foreground"
                                >
                                  {copy.stewardReportDiffUnavailableNotice}
                                </p>
                              )}
                              <div
                                data-steward-file-diff={file.path}
                                className="max-h-72 overflow-auto rounded-md border border-border bg-background font-mono text-xs"
                              >
                                {parsedDiffLines.map((line) => (
                                  <div
                                    key={line.id}
                                    className={cn(
                                      "px-2.5 py-0.5 whitespace-pre",
                                      line.kind === "hunk" && "bg-muted text-muted-foreground",
                                      line.kind === "added" &&
                                        "bg-success/12 text-success-foreground",
                                      line.kind === "removed" &&
                                        "bg-destructive/12 text-destructive",
                                      line.kind === "meta" && "text-muted-foreground",
                                      line.kind === "context" && "text-foreground",
                                    )}
                                  >
                                    {line.text || " "}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {lateInterjections.length > 0 && (
            <div className="rounded-lg border border-warning/40 bg-warning/10 p-3.5 text-sm">
              <p className="font-medium text-warning-foreground">
                {copy.stewardReportLateNotice.replace("{count}", String(lateInterjections.length))}
              </p>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-muted-foreground">
                {keyedLateInterjections.map((item) => (
                  <li key={item.key}>{item.text}</li>
                ))}
              </ul>
            </div>
          )}

          {error !== null && <div className="text-sm text-destructive">{error}</div>}

          {activeGate?.kind === "signoff" && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3.5">
              {!canAnswer && (
                <span className="mr-auto text-sm text-warning-foreground">
                  {copy.stewardPermissionDenied}
                </span>
              )}

              {lateInterjections.length > 0 ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("abort")}
                  >
                    {copy.stewardReportCancelBtn}
                  </Button>
                  <Button
                    type="button"
                    size="default"
                    variant="default"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("confirm_deliver")}
                  >
                    {busy ? copy.stewardSubmittingGate : copy.stewardReportConfirmLateBtn}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("cancel")}
                  >
                    {copy.stewardReportCancelBtn}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-signoff-local=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("accept_local")}
                  >
                    {copy.stewardReportKeepBranchLocalBtn}
                  </Button>
                  <Button
                    type="button"
                    size="default"
                    variant="default"
                    data-steward-signoff-accept=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("accept_pr")}
                  >
                    {busy
                      ? copy.stewardSubmittingGate
                      : copy.stewardReportKeepBranchPrimaryBtn
                          .replace("{branch}", reportView.branch)
                          .replace("{base}", effectiveBaseRef ?? micro.baseFallback)}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
