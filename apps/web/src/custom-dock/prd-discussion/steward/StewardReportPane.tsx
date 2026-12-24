import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { AssetResource } from "@t3tools/contracts/assets";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useLocale } from "gt-react";
import {
  AlertTriangle,
  ArrowUpRight,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Info,
  Lock,
  MessageSquarePlus,
  RotateCcw,
  X,
  ZoomIn,
} from "lucide-react";
import { useState } from "react";

import { useAssetUrlState } from "../../../assets/assetUrls";
import { HtmlRenderFrame } from "../../../components/chat/HtmlRenderFrame";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import { gitEnvironment } from "../../../state/git";
import { useEnvironmentQuery } from "../../../state/query";
import { reviewEnvironment } from "../../../state/review";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vcsEnvironment } from "../../../state/vcs";
import { useDockCopy } from "../../host/panelContext";
import type { StewardFailureDiagnostic } from "./stewardDiagnostics";
import type { StewardChatHandoffRequest } from "./stewardHandoff";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type {
  StewardDeliveredFile,
  StewardPrototypeScreen,
  StewardReportViewPayload,
  StewardSliceStatus,
  StewardUiScreenshot,
  StewardUiVisualCheckStatus,
} from "./stewardSchemas";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardReportPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId?: string | null | undefined;
  readonly runTitle?: string | undefined;
  readonly runStatus?: string | undefined;
  readonly projectWorkspaceRoot?: string | null | undefined;
  readonly fallbackThreadId?: ThreadId | null | undefined;
  readonly reportView: StewardReportViewPayload | null;
  readonly lockedPrototypes?: ReadonlyArray<StewardPrototypeScreen> | undefined;
  readonly activeGate: StewardActiveGate | null;
  readonly latestFailure?: StewardFailureDiagnostic | null | undefined;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
  readonly onHandOffToChat?:
    | ((request: StewardChatHandoffRequest) => void | Promise<void>)
    | undefined;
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

function reportSliceStatusLabel(
  status: StewardSliceStatus,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "success" | "info" | "secondary" | "error" | "warning";
} {
  switch (status) {
    case "completed":
      return { label: copy.stewardBuildSliceStatusCompleted, variant: "success" };
    case "waived":
      return { label: copy.stewardBuildSliceStatusWaived, variant: "warning" };
    case "running":
      return { label: copy.stewardBuildSliceStatusRunning, variant: "info" };
    case "pending":
      return { label: copy.stewardBuildSliceStatusPending, variant: "secondary" };
    case "failed":
      return { label: copy.stewardBuildSliceStatusFailed, variant: "error" };
    case "rolled_back":
      return { label: copy.stewardBuildSliceStatusRolledBack, variant: "warning" };
  }
}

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

function buildScreenshotAssetResource(
  shot: StewardUiScreenshot,
  fallbackThreadId: ThreadId | null,
): AssetResource | null {
  if (shot.path.startsWith("data:image/")) return null;
  const threadId =
    shot.threadId && shot.threadId.trim() !== ""
      ? ThreadId.make(shot.threadId.trim())
      : fallbackThreadId;
  if (threadId === null) return null;
  return {
    _tag: "media-file",
    threadId,
    path: shot.path,
  };
}

function StewardScreenshotImage({
  environmentId,
  shot,
  fallbackThreadId,
  className,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly shot: StewardUiScreenshot;
  readonly fallbackThreadId: ThreadId | null;
  readonly className: string;
}) {
  const copy = useDockCopy();
  const isDataUrl = shot.path.startsWith("data:image/");
  const resource = buildScreenshotAssetResource(shot, fallbackThreadId);
  const assetState = useAssetUrlState(isDataUrl ? null : environmentId, resource);
  const resolvedUrl = isDataUrl ? shot.path : assetState._tag === "Success" ? assetState.url : null;

  if (resolvedUrl !== null) {
    return <img src={resolvedUrl} alt={shot.label} className={className} />;
  }
  if (!isDataUrl && resource !== null && assetState._tag === "Loading") {
    return (
      <div className="flex size-full items-center justify-center px-3 text-center text-xs text-muted-foreground">
        {copy.stewardReportVisualLoading}
      </div>
    );
  }
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
      <Camera className="size-5 opacity-60" />
      <span>{copy.stewardReportVisualLoadFailed}</span>
      <span className="max-w-full truncate font-mono text-2xs">{shot.path}</span>
    </div>
  );
}

export function StewardReportPane({
  environmentId,
  runId,
  runTitle,
  runStatus,
  projectWorkspaceRoot,
  fallbackThreadId,
  reportView,
  lockedPrototypes,
  activeGate,
  latestFailure,
  onOpenThread,
  onHandOffToChat,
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

  const scopeKey = `${activeGate?.question.runId ?? runId ?? "none"}:${reportView?.branch ?? "none"}`;
  const signoffQuestionKey =
    activeGate?.kind === "signoff"
      ? `${activeGate.question.runId}:${activeGate.question.name}`
      : "none";
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [trackedSignoffQuestionKey, setTrackedSignoffQuestionKey] = useState(signoffQuestionKey);
  const [showFiles, setShowFiles] = useState(false);
  const [fileFilter, setFileFilter] = useState<FileFilterKind>("all");
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<"diff" | "merge" | null>(null);
  const [reworkComposerOpen, setReworkComposerOpen] = useState(false);
  const [reworkReason, setReworkReason] = useState("");
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [selectedLockedProtoId, setSelectedLockedProtoId] = useState<string | null>(null);
  const [showLockedProtoPreview, setShowLockedProtoPreview] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setTrackedSignoffQuestionKey(signoffQuestionKey);
    setShowFiles(false);
    setFileFilter("all");
    setExpandedFilePath(null);
    setCopiedKind(null);
    setReworkComposerOpen(false);
    setReworkReason("");
    setLightboxIndex(null);
    setSelectedLockedProtoId(null);
    setShowLockedProtoPreview(false);
    setHandoffBusy(false);
    setBusy(false);
    setError(null);
  } else if (trackedSignoffQuestionKey !== signoffQuestionKey) {
    setTrackedSignoffQuestionKey(signoffQuestionKey);
    setReworkComposerOpen(false);
    setReworkReason("");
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

  const signoffQuestionView =
    activeGate?.kind === "signoff" ? readWorkflowQuestion(activeGate.question) : null;
  const signoffChoicesByValue = new Map(
    (signoffQuestionView?.choices ?? []).map((choice) => [choice.value, choice] as const),
  );
  type SignoffChoiceValue =
    | "accept_pr"
    | "accept_local"
    | "approve"
    | "cancel"
    | "confirm_deliver"
    | "abort"
    | "request_rework"
    | "rework"
    | "continue_autonomy"
    | "finish_partial";
  const allowsSignoffChoice = (choice: SignoffChoiceValue): boolean =>
    signoffChoicesByValue.has(choice);
  const reworkChoiceValue: "request_rework" | "rework" | null = allowsSignoffChoice(
    "request_rework",
  )
    ? "request_rework"
    : allowsSignoffChoice("rework")
      ? "rework"
      : null;
  const reworkRequiresReason =
    reworkChoiceValue !== null &&
    signoffChoicesByValue.get(reworkChoiceValue)?.requireReason === true;

  const lateInterjections =
    activeGate?.kind === "signoff" ? (activeGate.data?.lateInterjections ?? []) : [];
  const isLateSignoff =
    activeGate?.kind === "signoff" &&
    (lateInterjections.length > 0 ||
      activeGate.question.name.includes("/late-check") ||
      ((signoffChoicesByValue.has("confirm_deliver") || signoffChoicesByValue.has("abort")) &&
        !signoffChoicesByValue.has("accept_pr") &&
        !signoffChoicesByValue.has("accept_local") &&
        !signoffChoicesByValue.has("approve") &&
        !signoffChoicesByValue.has("continue_autonomy") &&
        !signoffChoicesByValue.has("finish_partial")));

  const handleSignoff = async (choice: SignoffChoiceValue, reason?: string) => {
    const choiceMeta = signoffChoicesByValue.get(choice);
    if (
      busy ||
      environmentId === null ||
      activeGate?.kind !== "signoff" ||
      !canAnswer ||
      choiceMeta === undefined
    ) {
      return;
    }
    const trimmedReason = reason?.trim() ?? "";
    if (choiceMeta.requireReason && trimmedReason === "") {
      setError(copy.stewardReportReworkReasonRequired);
      return;
    }
    setBusy(true);
    setError(null);
    onSignoffSubmittingChange?.(true);
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(trimmedReason !== "" ? { reason: trimmedReason } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      onSignoffSubmittingChange?.(false);
      if (!isAtomCommandInterrupted(result)) {
        setError(extractFailure(result));
      }
    } else if (
      choice === "request_rework" ||
      choice === "rework" ||
      choice === "continue_autonomy"
    ) {
      setReworkComposerOpen(false);
      setReworkReason("");
      onSignoffSubmittingChange?.(false);
    }
  };

  const keyedLateInterjections = keyDeduplicatedList(lateInterjections);

  const advisoryNotes =
    reportView?.advisoryNotes && reportView.advisoryNotes.length > 0
      ? reportView.advisoryNotes
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.advisoryNotes ?? [])
        : [];
  const keyedAdvisoryNotes = keyDeduplicatedList(advisoryNotes);
  const keyedResidualRisks = keyDeduplicatedList(reportView?.residualRisks ?? []);
  const reportSlices =
    reportView?.slices && reportView.slices.length > 0
      ? reportView.slices
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.slices ?? [])
        : [];
  const isPartialDelivery =
    reportView?.partialDelivery === true ||
    (activeGate?.kind === "signoff" && activeGate.data?.partialDelivery === true);
  const deliveryOutcome = reportView?.deliveryOutcome;
  const isDelivered =
    reportView !== null && (reportView.delivered || deliveryOutcome === "delivered");
  const isBlockedOutcome = reportView !== null && deliveryOutcome === "blocked";
  const isPartialOutcome =
    reportView !== null && (deliveryOutcome === "partial" || isPartialDelivery);
  const isCandidatePreservedPartial = isPartialOutcome && reportSlices.length === 0;
  const waivedFindings =
    reportView?.waivedFindings && reportView.waivedFindings.length > 0
      ? reportView.waivedFindings
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.waivedFindings ?? [])
        : [];

  const effectiveLockedPrototypes =
    lockedPrototypes && lockedPrototypes.length > 0
      ? lockedPrototypes
      : (reportView?.lockedPrototypes ?? []);
  const activeLockedProto =
    effectiveLockedPrototypes.find((p) => p.id === selectedLockedProtoId) ??
    effectiveLockedPrototypes[0] ??
    null;

  const uiPageFiles =
    reportView?.uiPageFiles && reportView.uiPageFiles.length > 0
      ? reportView.uiPageFiles
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.uiPageFiles ?? [])
        : [];
  const uiScreenshots =
    reportView?.uiScreenshots && reportView.uiScreenshots.length > 0
      ? reportView.uiScreenshots
      : activeGate?.kind === "signoff"
        ? (activeGate.data?.uiScreenshots ?? [])
        : [];
  const uiVisualCheckStatus: StewardUiVisualCheckStatus =
    reportView?.uiVisualCheckStatus ??
    (activeGate?.kind === "signoff" ? activeGate.data?.uiVisualCheckStatus : undefined) ??
    (uiScreenshots.length > 0
      ? "verified_browser"
      : uiPageFiles.length > 0
        ? "missing_screenshots"
        : "not_applicable");
  const uiScreenshotUnavailableReason =
    reportView?.uiScreenshotUnavailableReason ??
    (activeGate?.kind === "signoff" ? activeGate.data?.uiScreenshotUnavailableReason : undefined) ??
    null;

  const rawInspectThreadId =
    reportView?.auditorThreadId ??
    reportView?.coderThreadId ??
    (activeGate?.kind === "signoff"
      ? (activeGate.data?.auditorThreadId ?? activeGate.data?.coderThreadId)
      : undefined) ??
    null;
  const screenshotThreadId =
    rawInspectThreadId && rawInspectThreadId.trim() !== ""
      ? ThreadId.make(rawInspectThreadId.trim())
      : (fallbackThreadId ?? null);
  const relatedThreadIds = Array.from(
    new Set(
      [
        reportView?.coderThreadId,
        reportView?.auditorThreadId,
        activeGate?.kind === "signoff" ? activeGate.data?.coderThreadId : null,
        activeGate?.kind === "signoff" ? activeGate.data?.auditorThreadId : null,
        fallbackThreadId,
      ].filter((id): id is string => typeof id === "string" && id.trim() !== ""),
    ),
  );
  const effectiveRunId = runId ?? activeGate?.question.runId ?? null;
  const activeLightboxShot =
    lightboxIndex !== null && lightboxIndex >= 0 && lightboxIndex < uiScreenshots.length
      ? uiScreenshots[lightboxIndex]!
      : null;

  const handleHandOffToChat = async () => {
    if (
      handoffBusy ||
      onHandOffToChat === undefined ||
      environmentId === null ||
      effectiveRunId === null
    ) {
      return;
    }
    const handoff = async () => {
      await onHandOffToChat({
        environmentId,
        runId: effectiveRunId,
        title: runTitle ?? "",
        status: runStatus ?? (isDelivered ? "completed" : "waiting"),
        projectWorkspaceRoot,
        branch: reportView?.branch ?? null,
        baseRef: effectiveBaseRef,
        worktreePath,
        commitSha: effectiveSealedSha,
        uiVisualCheckStatus,
        uiPageFiles,
        uiScreenshots,
        residualRisks: reportView?.residualRisks ?? [],
        advisoryNotes,
        relatedThreadIds,
      });
    };
    setHandoffBusy(true);
    await handoff().finally(() => setHandoffBusy(false));
  };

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
          failedStep={latestFailure}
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
              {isDelivered
                ? copy.stewardReportDeliveredKicker
                : isBlockedOutcome
                  ? copy.stewardReportBlockedKicker
                  : isCandidatePreservedPartial
                    ? copy.stewardReportCandidatePreservedKicker
                    : isPartialOutcome
                      ? copy.stewardReportPartialKicker
                      : copy.stewardReportKicker}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {isDelivered && isPartialOutcome && (
                <Badge variant="warning" data-steward-partial-delivery-badge="">
                  {isCandidatePreservedPartial
                    ? copy.stewardReportCandidatePreservedBadge
                    : copy.stewardReportPartialBadge}
                </Badge>
              )}
              {uiVisualCheckStatus === "verified_browser" && (
                <Badge variant="info" data-steward-ui-visual-badge="verified">
                  {copy.stewardReportUiVerifiedBadge}
                </Badge>
              )}
              {uiVisualCheckStatus === "missing_screenshots" && (
                <Badge variant="warning" data-steward-ui-visual-badge="missing">
                  {copy.stewardReportUiMissingBadge}
                </Badge>
              )}
              {effectiveAuditMode === "self_degraded" && (
                <Badge variant="warning" data-steward-self-degraded-badge="">
                  {copy.stewardReportSelfDegradedBadge}
                </Badge>
              )}
              {isDelivered ? (
                <Badge variant="success">{copy.stewardReportDeliveredPill}</Badge>
              ) : isBlockedOutcome ? (
                <Badge variant="destructive" data-steward-blocked-badge="">
                  {copy.stewardReportBlockedPill}
                </Badge>
              ) : isPartialOutcome ? (
                <Badge variant="warning" data-steward-partial-delivery-badge="">
                  {isCandidatePreservedPartial
                    ? copy.stewardReportCandidatePreservedBadge
                    : copy.stewardReportPartialBadge}
                </Badge>
              ) : uiVisualCheckStatus === "missing_screenshots" ? (
                <Badge variant="warning">{copy.stewardReportMissingPill}</Badge>
              ) : (
                <Badge variant="success">{copy.stewardReportGreenPill}</Badge>
              )}
            </div>
          </div>

          {isBlockedOutcome && (
            <div
              role="alert"
              data-steward-blocked-banner=""
              className="flex flex-col gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4"
            >
              <div className="flex items-center gap-2 text-sm font-semibold text-destructive">
                <AlertTriangle className="size-4 shrink-0" />
                <span>{copy.stewardReportBlockedTitle}</span>
              </div>
              {reportView.summary && reportView.summary.trim() !== "" && (
                <p className="text-xs leading-relaxed text-foreground">{reportView.summary}</p>
              )}
              {keyedAdvisoryNotes.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-foreground">
                  {keyedAdvisoryNotes.map((item) => (
                    <li key={item.key}>{item.text}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {isPartialOutcome && (
            <div
              role="status"
              data-steward-partial-delivery-banner=""
              className="flex flex-col gap-2.5 rounded-xl border border-warning/45 bg-warning/10 p-4"
            >
              <div className="flex items-center gap-2 text-sm font-semibold text-warning-foreground">
                <AlertTriangle className="size-4 shrink-0" />
                <span>
                  {isCandidatePreservedPartial
                    ? copy.stewardReportCandidatePreservedTitle
                    : copy.stewardReportPartialTitle}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-foreground">
                {isCandidatePreservedPartial
                  ? activeGate?.kind === "signoff"
                    ? copy.stewardReportCandidatePreservedDesc
                    : reportView.signoffChoice === "finish_partial" ||
                        runStatus === "completed" ||
                        runStatus === "failed" ||
                        runStatus === "cancelled" ||
                        runStatus === "stopped"
                      ? copy.stewardReportCandidatePreservedCompletedDesc
                      : copy.stewardReportCandidatePreservedContinuingDesc
                  : copy.stewardReportPartialDesc}
              </p>
              {isCandidatePreservedPartial &&
                reportView.summary &&
                reportView.summary.trim() !== "" && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {reportView.summary}
                  </p>
                )}
              {reportSlices.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {reportSlices.map((slice) => {
                    const statusInfo = reportSliceStatusLabel(slice.status, copy);
                    const sha = (slice.checkpointSha ?? slice.commitSha)?.slice(0, 7) ?? null;
                    return (
                      <div
                        key={slice.id}
                        data-steward-report-slice={slice.id}
                        data-slice-status={slice.status}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge size="sm" variant="outline">
                            <span className="font-mono">{slice.id}</span>
                          </Badge>
                          <span className="font-medium text-foreground">{slice.title}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {sha !== null && (
                            <Badge size="sm" variant="outline">
                              <span className="font-mono">{sha}</span>
                            </Badge>
                          )}
                          <Badge size="sm" variant={statusInfo.variant}>
                            {statusInfo.label}
                          </Badge>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {reportView.trustCards.map((card) => (
              <div
                key={card.key}
                data-steward-trust-card={card.key}
                data-passed={card.passed ? "true" : "false"}
                className={cn(
                  "flex flex-col gap-1.5 rounded-xl border p-3.5",
                  card.passed ? "border-border bg-background" : "border-warning/45 bg-warning/8",
                )}
              >
                <span className="text-xs text-muted-foreground">{card.label}</span>
                <span
                  className={cn(
                    "text-sm font-bold",
                    card.passed ? "text-success-foreground" : "text-warning-foreground",
                  )}
                >
                  {card.statusLabel}
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">{card.detail}</span>
              </div>
            ))}
          </div>

          {effectiveLockedPrototypes.length > 0 && (
            <div
              data-steward-report-locked-prototypes=""
              className="flex flex-col gap-3 rounded-xl border border-success/35 bg-success/6 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Lock className="size-4 shrink-0 text-success-foreground" />
                  <span className="text-sm font-semibold text-foreground">
                    {copy.stewardReportLockedProtoTitle}
                  </span>
                  <Badge size="sm" variant="success">
                    {copy.stewardReportLockedProtoCount.replace(
                      "{count}",
                      String(effectiveLockedPrototypes.length),
                    )}
                  </Badge>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-steward-report-toggle-proto=""
                  onClick={() => setShowLockedProtoPreview((prev) => !prev)}
                >
                  {showLockedProtoPreview
                    ? copy.stewardReportLockedProtoHideBtn
                    : copy.stewardReportLockedProtoShowBtn}
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {effectiveLockedPrototypes.map((screen, idx) => {
                  const selected = activeLockedProto?.id === screen.id;
                  return (
                    <Button
                      key={screen.id}
                      type="button"
                      size="xs"
                      variant={selected && showLockedProtoPreview ? "default" : "outline"}
                      onClick={() => {
                        setSelectedLockedProtoId(screen.id);
                        setShowLockedProtoPreview(true);
                      }}
                    >
                      {`${idx + 1}. ${screen.title}`}
                    </Button>
                  );
                })}
              </div>

              {showLockedProtoPreview && environmentId !== null && activeLockedProto !== null && (
                <div className="overflow-hidden rounded-lg border border-border bg-card p-2">
                  <HtmlRenderFrame
                    environmentId={environmentId}
                    htmlRender={{
                      attachmentId: activeLockedProto.attachmentId,
                      title: activeLockedProto.renderTitle,
                      height: activeLockedProto.height,
                    }}
                    threadRef={
                      screenshotThreadId !== null
                        ? { environmentId, threadId: screenshotThreadId }
                        : undefined
                    }
                  />
                </div>
              )}
            </div>
          )}

          {uiVisualCheckStatus === "verified_browser" && uiScreenshots.length > 0 && (
            <div
              data-steward-visual-gallery=""
              className="flex flex-col gap-3 rounded-xl border border-info/40 bg-info/5 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Camera className="size-4 shrink-0 text-info-foreground" />
                  <span className="text-sm font-semibold text-foreground">
                    {copy.stewardReportVisualTitle}
                  </span>
                  <Badge size="sm" variant="info">
                    {copy.stewardReportVisualCountBadge.replace(
                      "{count}",
                      String(uiScreenshots.length),
                    )}
                  </Badge>
                </div>
                {screenshotThreadId !== null &&
                  environmentId !== null &&
                  onOpenThread !== undefined && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        onOpenThread({
                          environmentId,
                          threadId: screenshotThreadId,
                          ...(effectiveRunId ? { runId: effectiveRunId } : {}),
                        })
                      }
                    >
                      <ArrowUpRight className="size-3.5" />
                      {copy.stewardReportVisualOpenThreadBtn}
                    </Button>
                  )}
              </div>

              <p className="text-xs leading-relaxed text-muted-foreground">
                {copy.stewardReportVisualSub}
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {uiScreenshots.map((shot, idx) => (
                  <button
                    key={shot.path}
                    type="button"
                    data-steward-visual-shot={shot.path}
                    onClick={() => setLightboxIndex(idx)}
                    className="group flex flex-col overflow-hidden rounded-lg border border-border bg-card text-left transition-colors hover:border-primary"
                  >
                    <div className="relative h-40 w-full overflow-hidden border-b border-border bg-muted/40">
                      <StewardScreenshotImage
                        environmentId={environmentId}
                        shot={shot}
                        fallbackThreadId={screenshotThreadId}
                        className="size-full object-cover object-top"
                      />
                      <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-foreground/75 px-2 py-0.5 text-2xs font-medium text-background">
                        <ZoomIn className="size-3" />
                        {copy.stewardReportVisualZoomHint}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {shot.label}
                        </span>
                        {shot.viewport && (
                          <Badge size="sm" variant="secondary">
                            {shot.viewport}
                          </Badge>
                        )}
                      </div>
                      {shot.caption && (
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {shot.caption}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                        <span className="truncate font-mono">{shot.url ?? shot.path}</span>
                        <span className="shrink-0">
                          {shot.source === "fallback"
                            ? copy.stewardReportVisualSourceFallback
                            : copy.stewardReportVisualSourceBrowser}
                        </span>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {uiVisualCheckStatus === "missing_screenshots" && (
            <div
              role="status"
              data-steward-visual-missing=""
              className="flex flex-col gap-2.5 rounded-xl border border-warning/45 bg-warning/10 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-warning-foreground">
                  <AlertTriangle className="size-4 shrink-0" />
                  <span>{copy.stewardReportVisualMissingTitle}</span>
                  <Badge size="sm" variant="warning">
                    {copy.stewardReportVisualMissingBadge}
                  </Badge>
                </div>
                {activeGate?.kind === "signoff" &&
                  !isLateSignoff &&
                  allowsSignoffChoice("request_rework") && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-steward-visual-recapture=""
                      disabled={!canAnswer || busy}
                      onClick={() =>
                        void handleSignoff(
                          "request_rework",
                          copy.stewardReportVisualRecaptureReason,
                        )
                      }
                    >
                      <RotateCcw className="size-3.5" />
                      {copy.stewardReportVisualRecaptureBtn}
                    </Button>
                  )}
              </div>

              <p className="text-xs leading-relaxed text-foreground">
                {copy.stewardReportVisualMissingSub}
              </p>

              {uiPageFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {uiPageFiles.slice(0, 8).map((filePath) => (
                    <Badge key={filePath} size="sm" variant="outline">
                      <span className="font-mono">{filePath}</span>
                    </Badge>
                  ))}
                </div>
              )}

              {uiScreenshotUnavailableReason && (
                <p className="text-xs text-muted-foreground">
                  {copy.stewardReportVisualMissingReason.replace(
                    "{reason}",
                    uiScreenshotUnavailableReason,
                  )}
                </p>
              )}

              <p className="text-xs leading-relaxed text-muted-foreground">
                {copy.stewardReportVisualMissingAdvice}
              </p>
            </div>
          )}

          {(keyedResidualRisks.length > 0 || waivedFindings.length > 0) && (
            <div
              data-steward-residual-risks=""
              className="flex flex-col gap-2.5 rounded-xl border border-warning/40 bg-warning/8 p-3.5 text-sm"
            >
              <div className="flex items-center gap-1.5 font-semibold text-warning-foreground">
                <AlertTriangle className="size-4 shrink-0" />
                <span>
                  {copy.stewardReportResidualRisksTitle.replace(
                    "{count}",
                    String(keyedResidualRisks.length + waivedFindings.length),
                  )}
                </span>
              </div>
              {keyedResidualRisks.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-foreground">
                  {keyedResidualRisks.map((item) => (
                    <li key={item.key}>{item.text}</li>
                  ))}
                </ul>
              )}
              {waivedFindings.length > 0 && (
                <div
                  data-steward-waived-findings=""
                  className="flex flex-col gap-1.5 border-t border-warning/30 pt-2.5"
                >
                  <span className="text-xs font-semibold text-warning-foreground">
                    {copy.stewardReportWaivedTitle.replace(
                      "{count}",
                      String(waivedFindings.length),
                    )}
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {waivedFindings.map((entry) => {
                      const findingId = "finding" in entry ? entry.finding.id : entry.id;
                      const findingSliceId =
                        "finding" in entry
                          ? (entry.waivedInSliceId ?? entry.finding.sliceId)
                          : entry.sliceId;
                      const findingContractId =
                        "finding" in entry ? entry.finding.contractId : entry.contractId;
                      const findingSummary =
                        "finding" in entry ? entry.finding.summary : entry.summary;
                      const reasonText = (
                        "finding" in entry
                          ? entry.waiverReason
                          : (entry.waiveReason ?? entry.waiverReason ?? entry.reason ?? "")
                      ).trim();
                      return (
                        <div
                          key={findingId}
                          data-steward-waived-finding={findingId}
                          className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge size="sm" variant="outline">
                              <span className="font-mono">{findingId}</span>
                            </Badge>
                            {findingSliceId && (
                              <Badge size="sm" variant="secondary">
                                <span className="font-mono">{findingSliceId}</span>
                              </Badge>
                            )}
                            {findingContractId && (
                              <Badge size="sm" variant="outline">
                                <span className="font-mono">{findingContractId}</span>
                              </Badge>
                            )}
                            <span className="font-medium text-foreground">{findingSummary}</span>
                          </div>
                          <p className="text-2xs leading-relaxed text-muted-foreground">
                            {copy.stewardReportWaivedReasonLabel.replace(
                              "{reason}",
                              reasonText !== "" ? reasonText : copy.stewardReportWaivedNoReason,
                            )}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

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

          {reworkComposerOpen && activeGate?.kind === "signoff" && reworkChoiceValue !== null && (
            <div
              data-steward-rework-composer=""
              className="flex flex-col gap-2.5 rounded-xl border border-warning/40 bg-warning/8 p-3.5"
            >
              <Textarea
                value={reworkReason}
                onChange={(event) => {
                  setReworkReason(event.target.value);
                  setError(null);
                }}
                rows={3}
                disabled={!canAnswer || busy}
                placeholder={
                  reworkRequiresReason
                    ? copy.stewardReportReworkPlaceholderRequired
                    : copy.stewardReportReworkPlaceholder
                }
                data-steward-rework-input=""
              />
              {reworkRequiresReason && reworkReason.trim() === "" && (
                <p
                  data-steward-rework-reason-required=""
                  className="text-xs text-warning-foreground"
                >
                  {copy.stewardReportReworkReasonRequired}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setReworkComposerOpen(false);
                    setReworkReason("");
                    setError(null);
                  }}
                >
                  {copy.cancel}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  data-steward-rework-submit=""
                  disabled={
                    !canAnswer || busy || (reworkRequiresReason && reworkReason.trim() === "")
                  }
                  onClick={() => void handleSignoff(reworkChoiceValue, reworkReason)}
                >
                  <RotateCcw className="size-3.5" />
                  {copy.stewardReportReworkSubmitBtn}
                </Button>
              </div>
            </div>
          )}

          {(activeGate?.kind === "signoff" ||
            (onHandOffToChat !== undefined && effectiveRunId !== null)) && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3.5">
              <div className="flex flex-wrap items-center gap-2">
                {onHandOffToChat !== undefined &&
                  environmentId !== null &&
                  effectiveRunId !== null && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-steward-handoff-chat=""
                      disabled={handoffBusy}
                      onClick={() => void handleHandOffToChat()}
                    >
                      <MessageSquarePlus className="size-3.5" />
                      {handoffBusy ? copy.stewardHandoffToChatBusy : copy.stewardHandoffToChatBtn}
                    </Button>
                  )}

                {activeGate?.kind === "signoff" && !canAnswer && (
                  <span className="text-sm text-warning-foreground">
                    {copy.stewardPermissionDenied}
                  </span>
                )}
              </div>

              {activeGate?.kind === "signoff" && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {isLateSignoff ? (
                    <>
                      {allowsSignoffChoice("abort") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-steward-signoff-abort=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("abort")}
                        >
                          {copy.stewardReportCancelBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("request_rework") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-steward-signoff-rework-late=""
                          disabled={!canAnswer || busy}
                          onClick={() => {
                            const next = !reworkComposerOpen;
                            if (
                              next &&
                              reworkReason.trim() === "" &&
                              lateInterjections.length > 0
                            ) {
                              setReworkReason(lateInterjections.join("\n"));
                            }
                            setReworkComposerOpen(next);
                            setError(null);
                          }}
                        >
                          <RotateCcw className="size-3.5" />
                          {copy.stewardReportRequestReworkLateBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("confirm_deliver") && (
                        <Button
                          type="button"
                          size="default"
                          variant="default"
                          data-steward-signoff-confirm-late=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("confirm_deliver")}
                        >
                          {busy ? copy.stewardSubmittingGate : copy.stewardReportConfirmLateBtn}
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      {allowsSignoffChoice("cancel") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-steward-signoff-cancel=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("cancel")}
                        >
                          {copy.stewardReportCancelBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("abort") && !allowsSignoffChoice("cancel") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-steward-signoff-abort=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("abort")}
                        >
                          {copy.stewardReportCancelBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("finish_partial") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-steward-signoff-finish-partial=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("finish_partial")}
                        >
                          {copy.stewardReportFinishPartialBtn}
                        </Button>
                      )}
                      {reworkChoiceValue !== null && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-steward-signoff-rework=""
                          disabled={!canAnswer || busy}
                          onClick={() => {
                            setReworkComposerOpen((prev) => !prev);
                            setError(null);
                          }}
                        >
                          <RotateCcw className="size-3.5" />
                          {copy.stewardReportRequestReworkBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("continue_autonomy") && (
                        <Button
                          type="button"
                          size="default"
                          variant="default"
                          data-steward-signoff-continue-autonomy=""
                          disabled={!canAnswer || busy}
                          onClick={() =>
                            void handleSignoff(
                              "continue_autonomy",
                              reworkComposerOpen && reworkReason.trim() !== ""
                                ? reworkReason
                                : undefined,
                            )
                          }
                        >
                          {busy
                            ? copy.stewardSubmittingGate
                            : copy.stewardReportContinueAutonomyBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("accept_local") && (
                        <Button
                          type="button"
                          size={allowsSignoffChoice("accept_pr") ? "sm" : "default"}
                          variant={allowsSignoffChoice("accept_pr") ? "outline" : "default"}
                          data-steward-signoff-local=""
                          disabled={!canAnswer || busy}
                          onClick={() => void handleSignoff("accept_local")}
                        >
                          {allowsSignoffChoice("accept_pr")
                            ? copy.stewardReportKeepBranchLocalBtn
                            : busy
                              ? copy.stewardSubmittingGate
                              : copy.stewardReportApproveBtn}
                        </Button>
                      )}
                      {allowsSignoffChoice("approve") &&
                        !allowsSignoffChoice("accept_local") &&
                        !allowsSignoffChoice("accept_pr") && (
                          <Button
                            type="button"
                            size="default"
                            variant="default"
                            data-steward-signoff-approve=""
                            disabled={!canAnswer || busy}
                            onClick={() => void handleSignoff("approve")}
                          >
                            {busy ? copy.stewardSubmittingGate : copy.stewardReportApproveBtn}
                          </Button>
                        )}
                      {allowsSignoffChoice("accept_pr") && (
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
                            : uiVisualCheckStatus === "missing_screenshots"
                              ? copy.stewardReportAcceptWithMissingBtn.replace(
                                  "{branch}",
                                  reportView.branch,
                                )
                              : copy.stewardReportKeepBranchPrimaryBtn
                                  .replace("{branch}", reportView.branch)
                                  .replace("{base}", effectiveBaseRef ?? micro.baseFallback)}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {activeLightboxShot !== null && lightboxIndex !== null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={activeLightboxShot.label}
          data-steward-visual-lightbox=""
          className="fixed inset-0 z-120 flex items-center justify-center bg-foreground/70 p-4 backdrop-blur-xs"
          onClick={() => setLightboxIndex(null)}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-4xl flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-semibold text-foreground">
                  {activeLightboxShot.label}
                </span>
                {activeLightboxShot.viewport && (
                  <Badge size="sm" variant="secondary">
                    {activeLightboxShot.viewport}
                  </Badge>
                )}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-steward-lightbox-close=""
                onClick={() => setLightboxIndex(null)}
              >
                <X className="size-3.5" />
                {copy.stewardReportVisualLightboxClose}
              </Button>
            </div>

            <div className="flex min-h-64 max-h-[65vh] items-center justify-center overflow-auto scrollbar-gutter-both rounded-lg border border-border bg-muted/30 p-2">
              <StewardScreenshotImage
                environmentId={environmentId}
                shot={activeLightboxShot}
                fallbackThreadId={screenshotThreadId}
                className="max-h-[60vh] max-w-full rounded object-contain"
              />
            </div>

            {activeLightboxShot.caption && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {activeLightboxShot.caption}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate font-mono">{activeLightboxShot.path}</span>
              {uiScreenshots.length > 1 && (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-steward-lightbox-prev=""
                    onClick={() =>
                      setLightboxIndex(
                        (lightboxIndex - 1 + uiScreenshots.length) % uiScreenshots.length,
                      )
                    }
                  >
                    <ChevronLeft className="size-3.5" />
                    {copy.stewardReportVisualLightboxPrev}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-steward-lightbox-next=""
                    onClick={() => setLightboxIndex((lightboxIndex + 1) % uiScreenshots.length)}
                  >
                    {copy.stewardReportVisualLightboxNext}
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
