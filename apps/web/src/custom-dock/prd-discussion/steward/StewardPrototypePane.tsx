import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Columns2,
  Lock,
  Maximize2,
  Pencil,
  Play,
  Plus,
  Unlock,
  X,
} from "lucide-react";
import { useState, type FormEvent } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Toggle, ToggleGroup } from "../../../components/ui/toggle-group";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  annotationsFor,
  formatAnnotationArea,
  isPrototypeViewport,
  type PrototypeAnnotation,
  type PrototypeGroup,
  type PrototypeViewport,
} from "../../core/prototypes";
import { useDockCopy } from "../../host/panelContext";
import { AnnotationRail } from "../../prototype/AnnotationRail";
import { PROTOTYPE_VIEWPORTS } from "../../prototype/PrototypeControls";
import { annotationKindLabel, prototypeViewportLabel } from "../../prototype/prototypeMessages";
import { PrototypeStage } from "../../prototype/PrototypeStage";
import {
  PrototypeStoreProvider,
  createPrototypeStore,
  usePrototypeStore,
  usePrototypeStoreApi,
  type PrototypeMode,
} from "../../prototype/prototypeStore";
import type { StewardFailureDiagnostic } from "./stewardDiagnostics";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type {
  StewardPrototypeRevision,
  StewardPrototypeScreen,
  StewardPrototypeViewPayload,
  StewardRunPhase,
} from "./stewardSchemas";
import type { StewardActiveGate, StewardRosterMemberState } from "./useChiefStewardRun";

export interface StewardPrototypePaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly prototypeView: StewardPrototypeViewPayload | null;
  readonly runPhase?: StewardRunPhase | undefined;
  readonly runEndedAtMs?: number | null | undefined;
  readonly designSkipped?: boolean | undefined;
  readonly activeGate: StewardActiveGate | null;
  readonly latestFailure?: StewardFailureDiagnostic | null | undefined;
  readonly activeStewardMember: StewardRosterMemberState | null;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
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

function buildPrototypeGroup(
  groupId: string,
  screens: ReadonlyArray<StewardPrototypeScreen>,
): PrototypeGroup {
  return {
    id: groupId,
    topic: "",
    variants: screens.map((screen, idx) => ({
      id: screen.id,
      key: String(idx + 1),
      name: screen.title,
      htmlRender: {
        attachmentId: screen.attachmentId,
        title: screen.renderTitle,
        height: screen.height,
      },
    })),
  };
}

function formatStewardAnnotationLine(
  copy: ReturnType<typeof useDockCopy>,
  screens: ReadonlyArray<StewardPrototypeScreen>,
  annotation: PrototypeAnnotation,
  index: number,
): string {
  const screenTitle =
    screens.find((s) => s.id === annotation.variantId)?.title ?? annotation.variantId;
  const kind = annotationKindLabel(copy, annotation.kind);
  const viewport = prototypeViewportLabel(copy, annotation.viewport);
  const area = formatAnnotationArea(annotation);
  return `${index + 1}. [${screenTitle} · ${kind} · ${viewport} · ${area}] ${annotation.text}`;
}

function StewardPrototypeStudioInner({
  environmentId,
  runId,
  prototypeView,
  runPhase,
  runEndedAtMs,
  designSkipped,
  activeGate,
  latestFailure,
  activeStewardMember,
  onOpenThread,
}: StewardPrototypePaneProps) {
  const copy = useDockCopy();
  const isRunStopped = runPhase === "cancelled";
  const isRunEnded = isRunStopped || runPhase === "done";
  const hasMovedPastPrototype =
    runPhase === "design" || runPhase === "build" || runPhase === "report" || runPhase === "done";
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward prototype answer",
    reportFailure: false,
  });

  const store = usePrototypeStoreApi();
  const allAnnotations = usePrototypeStore((state) => state.annotations);

  const activeGateData = activeGate?.kind === "prototype" ? activeGate.data : null;
  const latestRevision = prototypeView?.revision ?? activeGateData?.revision ?? 1;
  const maxRevisions = prototypeView?.maxRevisions ?? activeGateData?.maxRevisions ?? 4;
  const latestScreens: ReadonlyArray<StewardPrototypeScreen> =
    prototypeView?.screens && prototypeView.screens.length > 0
      ? prototypeView.screens
      : (activeGateData?.screens ?? []);
  const revisions: ReadonlyArray<StewardPrototypeRevision> =
    prototypeView?.revisions && prototypeView.revisions.length > 0
      ? prototypeView.revisions
      : latestScreens.length > 0
        ? [
            {
              revision: latestRevision,
              summary: prototypeView?.summary ?? activeGateData?.summary ?? "",
              screens: latestScreens,
            },
          ]
        : [];

  const initialLockedIds: ReadonlyArray<string> =
    prototypeView?.lockedScreenIds ?? activeGateData?.lockedScreenIds ?? [];

  const gateKey = `${runId ?? "none"}:${activeGate?.kind === "prototype" ? activeGate.question.name : "view"}:r${latestRevision}`;
  const [trackedGateKey, setTrackedGateKey] = useState(gateKey);
  const [viewedRevision, setViewedRevision] = useState(latestRevision);
  const [selectedScreenId, setSelectedScreenId] = useState(latestScreens[0]?.id ?? "");
  const [lockedScreenIds, setLockedScreenIds] = useState<ReadonlyArray<string>>(initialLockedIds);
  const [mode, setMode] = useState<PrototypeMode>(
    activeGate?.kind === "prototype" ? "annotate" : "browse",
  );
  const [viewport, setViewport] = useState<PrototypeViewport>("desktop");
  const [quickNoteText, setQuickNoteText] = useState("");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenCompare, setFullscreenCompare] = useState(false);
  const [liveExpanded, setLiveExpanded] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (trackedGateKey !== gateKey) {
    setTrackedGateKey(gateKey);
    setViewedRevision(latestRevision);
    setSelectedScreenId(latestScreens[0]?.id ?? "");
    setLockedScreenIds(initialLockedIds);
    setMode(activeGate?.kind === "prototype" ? "annotate" : "browse");
    setQuickNoteText("");
    setFullscreenOpen(false);
    setFullscreenCompare(false);
    setBusy(false);
    setError(null);
  }

  const isViewingLatest = viewedRevision === latestRevision;
  const activeRevisionObj =
    revisions.find((r) => r.revision === viewedRevision) ?? revisions.at(-1) ?? null;
  const displayedScreens = activeRevisionObj?.screens ?? latestScreens;
  const currentScreen =
    displayedScreens.find((s) => s.id === selectedScreenId) ?? displayedScreens[0] ?? null;
  const groupId = `steward-proto:${runId ?? "none"}:r${viewedRevision}`;
  const latestGroupId = `steward-proto:${runId ?? "none"}:r${latestRevision}`;
  const group = buildPrototypeGroup(groupId, displayedScreens);
  const currentVariant =
    group.variants.find((v) => v.id === currentScreen?.id) ?? group.variants[0] ?? null;

  const isGateEditable = activeGate?.kind === "prototype" && isViewingLatest && !busy;
  const isApproved = prototypeView?.approved === true && activeGate?.kind !== "prototype";
  const isSkipped = prototypeView?.skipped === true && activeGate?.kind !== "prototype";

  const latestAnnotations = allAnnotations.filter((a) => a.groupId === latestGroupId);
  const displayedAnnotations = allAnnotations.filter((a) => a.groupId === groupId);
  const annotationIdsKey = latestAnnotations.map((a) => `${a.id}:${a.variantId}`).join(",");
  const [trackedAnnotationKey, setTrackedAnnotationKey] = useState(annotationIdsKey);
  if (trackedAnnotationKey !== annotationIdsKey) {
    const prevSet = new Set(trackedAnnotationKey.split(",").filter(Boolean));
    setTrackedAnnotationKey(annotationIdsKey);
    const newlyAddedScreens = new Set(
      latestAnnotations
        .filter((a) => !prevSet.has(`${a.id}:${a.variantId}`))
        .map((a) => a.variantId),
    );
    if (newlyAddedScreens.size > 0) {
      setLockedScreenIds((prev) =>
        prev.some((id) => newlyAddedScreens.has(id))
          ? prev.filter((id) => !newlyAddedScreens.has(id))
          : prev,
      );
    }
  }
  const currentPageAnnotations =
    currentVariant !== null
      ? annotationsFor(displayedAnnotations, group.id, currentVariant.id, viewport)
      : [];

  const screenIdSet = new Set(latestScreens.map((s) => s.id));
  const effectiveLockedIds = isApproved
    ? latestScreens.map((s) => s.id)
    : lockedScreenIds.filter((id) => screenIdSet.has(id));
  const lockedSet = new Set(effectiveLockedIds);
  const lockedCount = effectiveLockedIds.length;
  const totalScreens = latestScreens.length;
  const allLocked = totalScreens > 0 && lockedCount === totalScreens;
  const totalNotes = latestAnnotations.length;
  const isCurrentLocked = currentScreen !== null && lockedSet.has(currentScreen.id);
  const canRevise = activeGate?.kind === "prototype" && latestRevision < maxRevisions;
  const canApprove =
    activeGate?.kind === "prototype" &&
    isViewingLatest &&
    allLocked &&
    totalNotes === 0 &&
    canAnswer &&
    !busy;

  const rawThreadId =
    prototypeView?.threadId ?? activeGateData?.threadId ?? activeStewardMember?.threadId ?? null;
  const threadRef =
    environmentId !== null && rawThreadId !== null && rawThreadId.trim() !== ""
      ? { environmentId, threadId: ThreadId.make(rawThreadId.trim()) }
      : undefined;

  const toggleScreenLock = (screenId: string) => {
    if (!isGateEditable) return;
    setError(null);
    setLockedScreenIds((prev) =>
      prev.includes(screenId) ? prev.filter((id) => id !== screenId) : [...prev, screenId],
    );
  };

  const handleLockAll = () => {
    if (!isGateEditable) return;
    setError(null);
    setLockedScreenIds(latestScreens.map((s) => s.id));
  };

  const handleQuickAddNote = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = quickNoteText.trim();
    if (!trimmed || currentVariant === null || !isGateEditable) return;
    store.getState().startDraft({
      groupId: group.id,
      variantId: currentVariant.id,
      viewport,
      shape: "point",
      box: { x: 43, y: 45, w: 14, h: 9 },
      pin: { x: 50, y: 50 },
    });
    store.getState().setDraftKind("layout");
    store.getState().setDraftText(trimmed);
    store.getState().commitDraft(trimmed);
    setLockedScreenIds((prev) => prev.filter((id) => id !== currentVariant.id));
    setQuickNoteText("");
    setError(null);
  };

  const handleDecision = async (choice: "approve" | "revise_prototype" | "cancel") => {
    if (busy || environmentId === null || activeGate?.kind !== "prototype" || !canAnswer) return;
    if (choice === "approve" && (!allLocked || totalNotes > 0)) {
      return;
    }
    if (choice === "revise_prototype" && totalNotes === 0) {
      setError(copy.stewardProtoReviseNeedNotesError);
      return;
    }

    setBusy(true);
    setError(null);

    const reasonPayload =
      choice === "approve"
        ? JSON.stringify({ lockedScreenIds: effectiveLockedIds })
        : choice === "revise_prototype"
          ? JSON.stringify({
              lockedScreenIds: effectiveLockedIds,
              feedbackLines: latestAnnotations.map((annotation, idx) =>
                formatStewardAnnotationLine(copy, latestScreens, annotation, idx),
              ),
            })
          : undefined;

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(reasonPayload !== undefined ? { reason: reasonPayload } : {}),
      },
    });

    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractFailure(result));
    }
  };

  const secondaryCompareVariant =
    group.variants.length > 1 && currentVariant !== null
      ? (group.variants.find((v) => v.id !== currentVariant.id) ?? null)
      : null;

  return (
    <section data-steward-prototype-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          failedStep={latestFailure}
          onOpenThread={onOpenThread}
        />
      )}

      {isSkipped ? (
        <div
          data-steward-prototype-skipped=""
          className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-base font-semibold text-foreground">
              {copy.stewardJourneyPrototypeTitle}
            </span>
            <Badge variant="secondary">{copy.stewardBuildStateSkipped}</Badge>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {copy.stewardProtoSkippedDesc}
          </p>
        </div>
      ) : displayedScreens.length === 0 && !isRunStopped && hasMovedPastPrototype ? (
        <div
          role="status"
          data-steward-prototype-bypassed=""
          className="flex flex-col gap-3 rounded-xl border border-warning/40 bg-warning/8 p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-base font-semibold text-foreground">
              <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
              <span>{copy.stewardProtoBypassedTitle}</span>
            </div>
            <Badge variant="warning">{copy.stewardProtoBypassedBadge}</Badge>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {copy.stewardProtoBypassedDesc}
          </p>
          {environmentId !== null &&
            activeStewardMember?.threadId !== null &&
            activeStewardMember?.threadId !== undefined &&
            onOpenThread !== undefined && (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onOpenThread({
                      environmentId,
                      threadId: activeStewardMember.threadId!,
                      ...(runId !== null ? { runId } : {}),
                    })
                  }
                >
                  <ArrowUpRight className="size-3.5" />
                  {copy.stewardLiveOpenThread}
                </Button>
              </div>
            )}
        </div>
      ) : displayedScreens.length === 0 ? (
        <div
          className={cn(
            "overflow-hidden rounded-xl border bg-card",
            isRunStopped ? "border-destructive/35" : "border-info/45",
          )}
        >
          <button
            type="button"
            onClick={() => setLiveExpanded((prev) => !prev)}
            className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left hover:bg-muted/40"
          >
            <div>
              <div className="text-base font-semibold text-foreground">
                {isRunStopped ? copy.stewardProtoStoppedKicker : copy.stewardProtoInProgressKicker}
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {isRunStopped
                  ? copy.stewardStoppedBannerDefaultReason
                  : copy.stewardProtoInProgressDesc}
              </p>
            </div>
            <Badge variant={isRunStopped ? "error" : "info"}>
              {isRunStopped
                ? copy.stewardBuildStateStopped
                : liveExpanded
                  ? copy.stewardBuildStateRunningCollapse
                  : copy.stewardBuildStateRunningExpand}
            </Badge>
          </button>

          {liveExpanded && environmentId !== null && activeStewardMember !== null && (
            <StewardLivePanel
              environmentId={environmentId}
              threadId={activeStewardMember.threadId}
              runId={runId ?? undefined}
              startedAtMs={activeStewardMember.startedAtMs}
              endedAtMs={activeStewardMember.endedAtMs ?? runEndedAtMs ?? null}
              isLive={!isRunEnded}
              modelLabel={activeStewardMember.modelLabel}
              fallbackDescription={activeStewardMember.doing}
              onOpenThread={onOpenThread}
            />
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3.5 py-2.5">
            <div
              role="tablist"
              aria-label={copy.stewardProtoScreenListLabel}
              className="flex flex-wrap items-center gap-1.5"
            >
              {displayedScreens.map((screen, idx) => {
                const isSelected = currentScreen?.id === screen.id;
                const pageNoteCount = displayedAnnotations.filter(
                  (a) => a.variantId === screen.id,
                ).length;
                const screenLocked = isViewingLatest
                  ? lockedSet.has(screen.id)
                  : screen.locked === true;
                return (
                  <button
                    key={screen.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-steward-proto-screen={screen.id}
                    data-locked={screenLocked ? "true" : "false"}
                    onClick={() => setSelectedScreenId(screen.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                      isSelected
                        ? "border-primary bg-primary/12 text-foreground"
                        : "border-border bg-card text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-2 rounded-full",
                        screenLocked
                          ? "bg-success"
                          : pageNoteCount > 0
                            ? "bg-warning"
                            : "bg-border",
                      )}
                    />
                    <span>
                      {idx + 1}. {screen.title}
                    </span>
                    {screenLocked ? (
                      <span className="inline-flex items-center gap-0.5 text-2xs text-success-foreground">
                        <Lock className="size-3" />
                        {copy.stewardProtoTabLocked}
                      </span>
                    ) : pageNoteCount > 0 ? (
                      <span className="text-2xs text-warning-foreground">
                        {copy.stewardProtoTabNotes.replace("{count}", String(pageNoteCount))}
                      </span>
                    ) : (
                      <span className="text-2xs text-muted-foreground">
                        {copy.stewardProtoTabPending}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {revisions.length > 1 && (
                <ToggleGroup
                  aria-label={copy.stewardProtoRevLabel}
                  value={[String(viewedRevision)]}
                  onValueChange={(next) => {
                    const revNum = Number(next[0]);
                    if (Number.isInteger(revNum) && revNum >= 1) {
                      setViewedRevision(revNum);
                    }
                  }}
                >
                  {revisions.map((revItem) => (
                    <Toggle key={revItem.revision} value={String(revItem.revision)}>
                      {`R${revItem.revision}`}
                    </Toggle>
                  ))}
                </ToggleGroup>
              )}

              <Button
                type="button"
                size="xs"
                variant="outline"
                data-steward-proto-fullscreen=""
                onClick={() => {
                  setFullscreenCompare(false);
                  setFullscreenOpen(true);
                }}
              >
                <Maximize2 className="size-3.5" />
                {copy.stewardProtoFullscreenBtn}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label={copy.protoModeLabel}
                value={[mode]}
                onValueChange={(next) => {
                  const nextMode = next[0];
                  if (nextMode === "annotate" || nextMode === "browse") {
                    setMode(nextMode);
                  }
                }}
              >
                <Toggle value="annotate" data-steward-proto-mode="annotate">
                  <Pencil className="size-3" />
                  {copy.protoModeAnnotate}
                </Toggle>
                <Toggle value="browse" data-steward-proto-mode="browse">
                  <Play className="size-3" />
                  {copy.protoModeBrowse}
                </Toggle>
              </ToggleGroup>

              <ToggleGroup
                aria-label={copy.protoViewportLabel}
                value={[viewport]}
                onValueChange={(next) => {
                  const nextVp = next[0];
                  if (isPrototypeViewport(nextVp)) setViewport(nextVp);
                }}
              >
                {PROTOTYPE_VIEWPORTS.map((candidate) => (
                  <Toggle key={candidate} value={candidate}>
                    {prototypeViewportLabel(copy, candidate)}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>

            <div className="flex items-center gap-2">
              {isApproved ? (
                <Badge variant="success" data-steward-proto-approved-badge="">
                  <CheckCircle2 className="size-3" />
                  {copy.stewardProtoApprovedBadge}
                </Badge>
              ) : (
                currentScreen !== null && (
                  <Button
                    type="button"
                    size="xs"
                    variant={isCurrentLocked ? "secondary" : "outline"}
                    data-steward-proto-lock-page=""
                    data-locked={isCurrentLocked ? "true" : "false"}
                    disabled={!isGateEditable}
                    onClick={() => toggleScreenLock(currentScreen.id)}
                  >
                    {isCurrentLocked ? (
                      <Lock className="size-3.5 text-success-foreground" />
                    ) : (
                      <Unlock className="size-3.5" />
                    )}
                    {isCurrentLocked
                      ? copy.stewardProtoUnlockPageBtn
                      : copy.stewardProtoLockPageBtn}
                  </Button>
                )
              )}
            </div>
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_248px] border-b border-border max-[720px]:grid-cols-1">
            <div className="flex min-w-0 flex-col gap-2.5 border-r border-border bg-background p-3.5 max-[720px]:border-r-0 max-[720px]:border-b">
              {isCurrentLocked && isViewingLatest && !isApproved && currentScreen !== null && (
                <div
                  data-steward-proto-locked-banner=""
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success-foreground"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="size-3.5 shrink-0" />
                    {copy.stewardProtoLockedBanner}
                  </span>
                  {isGateEditable && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => toggleScreenLock(currentScreen.id)}
                    >
                      {copy.stewardProtoUnlockShortBtn}
                    </Button>
                  )}
                </div>
              )}

              {currentScreen?.summary && currentScreen.summary.trim() !== "" && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {currentScreen.summary}
                </p>
              )}

              {environmentId !== null && currentVariant !== null && currentScreen !== null && (
                <PrototypeStage
                  key={`${group.id}:${currentVariant.id}:${viewport}`}
                  environmentId={environmentId}
                  threadRef={threadRef}
                  group={group}
                  variant={currentVariant}
                  viewport={viewport}
                  mode={isGateEditable ? mode : "browse"}
                  caption={`${currentScreen.title} · R${viewedRevision}`}
                  annotate={isGateEditable}
                />
              )}
            </div>

            <div className="flex min-w-0 flex-col justify-between bg-card">
              <div className="min-h-0 flex-1">
                {currentVariant !== null && (
                  <AnnotationRail
                    group={group}
                    variant={currentVariant}
                    viewport={viewport}
                    mode={isGateEditable ? mode : "browse"}
                    annotations={currentPageAnnotations}
                    onStartAnnotate={() => setMode("annotate")}
                  />
                )}
              </div>

              <div className="flex flex-col gap-2 border-t border-border p-2.5">
                <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                  <span>{copy.stewardProtoAllNotesLabel}</span>
                  <Badge
                    size="sm"
                    variant={totalNotes > 0 ? "warning" : "secondary"}
                    data-steward-proto-total-notes=""
                  >
                    {copy.stewardProtoTotalNotesBadge.replace("{count}", String(totalNotes))}
                  </Badge>
                </div>

                {isGateEditable && (
                  <form onSubmit={handleQuickAddNote} className="flex items-center gap-1.5">
                    <Input
                      size="sm"
                      data-steward-proto-quick-note-input=""
                      value={quickNoteText}
                      placeholder={copy.stewardProtoQuickNotePlaceholder}
                      onChange={(event) => setQuickNoteText(event.target.value)}
                    />
                    <Button
                      type="submit"
                      size="xs"
                      variant="outline"
                      data-steward-proto-quick-note-submit=""
                      disabled={quickNoteText.trim() === ""}
                    >
                      <Plus className="size-3" />
                      {copy.stewardProtoQuickNoteBtn}
                    </Button>
                  </form>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 bg-info/5 px-4 py-3">
            {!canAnswer && activeGate?.kind === "prototype" && (
              <div className="text-sm text-warning-foreground">{copy.stewardPermissionDenied}</div>
            )}

            {error !== null && <div className="text-sm text-destructive">{error}</div>}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="inline-flex items-center gap-1" aria-hidden="true">
                  {latestScreens.map((screen) => (
                    <span
                      key={screen.id}
                      className={cn(
                        "h-1.5 w-5 rounded-full transition-colors",
                        lockedSet.has(screen.id) ? "bg-success" : "bg-border",
                      )}
                    />
                  ))}
                </div>
                <div className="flex flex-col">
                  <span
                    data-steward-proto-lock-progress=""
                    className="text-xs font-semibold text-foreground"
                  >
                    {copy.stewardProtoLockProgress
                      .replace("{locked}", String(lockedCount))
                      .replace("{total}", String(totalScreens))}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {isApproved
                      ? copy.stewardProtoHintApproved
                      : allLocked && totalNotes === 0
                        ? copy.stewardProtoHintReady
                        : totalNotes > 0
                          ? copy.stewardProtoHintHasNotes.replace("{count}", String(totalNotes))
                          : copy.stewardProtoHintPending.replace(
                              "{count}",
                              String(totalScreens - lockedCount),
                            )}
                  </span>
                </div>
              </div>

              {activeGate?.kind === "prototype" && isViewingLatest && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-steward-proto-cancel=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleDecision("cancel")}
                  >
                    {copy.stewardDesignCancelBtn}
                  </Button>

                  {canRevise && (
                    <Button
                      type="button"
                      size="sm"
                      variant="warning-outline"
                      data-steward-proto-revise=""
                      disabled={!canAnswer || busy || totalNotes === 0}
                      onClick={() => void handleDecision("revise_prototype")}
                    >
                      {totalNotes > 0
                        ? copy.stewardProtoReviseWithNotesBtn.replace("{count}", String(totalNotes))
                        : copy.stewardProtoReviseBtn}
                    </Button>
                  )}

                  {!allLocked && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-steward-proto-lock-all=""
                      disabled={!canAnswer || busy}
                      onClick={handleLockAll}
                    >
                      <Lock className="size-3.5" />
                      {copy.stewardProtoLockAllBtn}
                    </Button>
                  )}

                  <Button
                    type="button"
                    size="default"
                    variant="default"
                    data-steward-proto-approve=""
                    disabled={!canApprove}
                    onClick={() => void handleDecision("approve")}
                  >
                    {busy
                      ? copy.stewardSubmittingGate
                      : canApprove
                        ? designSkipped
                          ? copy.stewardProtoApproveStartBuildBtn
                          : copy.stewardProtoApproveBtn
                        : !allLocked
                          ? copy.stewardProtoRemainingLockBtn.replace(
                              "{count}",
                              String(totalScreens - lockedCount),
                            )
                          : copy.stewardProtoResolveNotesBtn.replace("{count}", String(totalNotes))}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {fullscreenOpen &&
        environmentId !== null &&
        currentVariant !== null &&
        currentScreen !== null && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={copy.stewardProtoFullscreenTitle}
            data-steward-proto-studio-modal=""
            className="fixed inset-0 z-100 flex flex-col bg-background"
          >
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-foreground">
                  {copy.stewardProtoFullscreenTitle}
                </span>
                <Badge size="sm" variant="secondary">
                  {`${currentScreen.title} · R${viewedRevision}`}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {secondaryCompareVariant !== null && (
                  <Button
                    type="button"
                    size="xs"
                    variant={fullscreenCompare ? "secondary" : "outline"}
                    onClick={() => setFullscreenCompare((prev) => !prev)}
                  >
                    <Columns2 className="size-3.5" />
                    {fullscreenCompare ? copy.protoStudioSingle : copy.protoStudioCompare}
                  </Button>
                )}
                <ToggleGroup
                  aria-label={copy.protoViewportLabel}
                  value={[viewport]}
                  onValueChange={(next) => {
                    const nextVp = next[0];
                    if (isPrototypeViewport(nextVp)) setViewport(nextVp);
                  }}
                >
                  {PROTOTYPE_VIEWPORTS.map((candidate) => (
                    <Toggle key={candidate} value={candidate}>
                      {prototypeViewportLabel(copy, candidate)}
                    </Toggle>
                  ))}
                </ToggleGroup>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={copy.cancel}
                  onClick={() => setFullscreenOpen(false)}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both p-5">
              {fullscreenCompare && secondaryCompareVariant !== null ? (
                <div className="mx-auto grid max-w-7xl grid-cols-1 gap-5 lg:grid-cols-2">
                  <PrototypeStage
                    key={`fs-a:${group.id}:${currentVariant.id}:${viewport}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    group={group}
                    variant={currentVariant}
                    viewport={viewport}
                    mode="browse"
                    caption={`${currentVariant.name} · R${viewedRevision}`}
                    annotate={false}
                    elevated
                  />
                  <PrototypeStage
                    key={`fs-b:${group.id}:${secondaryCompareVariant.id}:${viewport}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    group={group}
                    variant={secondaryCompareVariant}
                    viewport={viewport}
                    mode="browse"
                    caption={`${secondaryCompareVariant.name} · R${viewedRevision}`}
                    annotate={false}
                    elevated
                  />
                </div>
              ) : (
                <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
                  <PrototypeStage
                    key={`fs-single:${group.id}:${currentVariant.id}:${viewport}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    group={group}
                    variant={currentVariant}
                    viewport={viewport}
                    mode={isGateEditable ? mode : "browse"}
                    caption={`${currentScreen.title} · R${viewedRevision}`}
                    annotate={isGateEditable}
                    elevated
                  />
                  <div className="overflow-hidden rounded-xl border border-border bg-card">
                    <AnnotationRail
                      group={group}
                      variant={currentVariant}
                      viewport={viewport}
                      mode={isGateEditable ? mode : "browse"}
                      annotations={currentPageAnnotations}
                      layout="studio"
                      onStartAnnotate={() => setMode("annotate")}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
    </section>
  );
}

export function StewardPrototypePane(props: StewardPrototypePaneProps) {
  const [store] = useState(() => createPrototypeStore());
  return (
    <PrototypeStoreProvider store={store}>
      <StewardPrototypeStudioInner {...props} />
    </PrototypeStoreProvider>
  );
}
