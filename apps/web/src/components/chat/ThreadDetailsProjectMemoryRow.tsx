import { useAtomValue } from "@effect/atom-react";
import {
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  projectMemoryCaptureNoticeLabel,
} from "@t3tools/client-runtime/project-memory";
import { projectMemoryExtractionTarget } from "@t3tools/client-runtime/text-generators";
import { resolveProjectMemoryMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { DEFAULT_PROJECT_MEMORY_MODE } from "@t3tools/contracts/projectMemory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { BookMarkedIcon, LockIcon, NetworkIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { formatFullTimestamp } from "../../timestampFormat";
import { useServerConfigs } from "../../state/entities";
import {
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
} from "../../state/projectMemory";
import { useProjectMemoryTargetArrivalPulse } from "../../state/projectMemoryMotion";
import { useEnvironmentQuery } from "../../state/query";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadDetailsProjectMemoryRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly isServerThread: boolean;
  readonly isScratchProject: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const serverConfig = useServerConfigs().get(props.environmentId);
  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(props.environmentId));
  const summaryQuery = useEnvironmentQuery(
    canRead && !props.isScratchProject
      ? projectMemoryEnvironment.summary({
          environmentId: props.environmentId,
          input: {
            projectId: props.projectId,
            ...(props.isServerThread ? { threadId: props.threadId } : {}),
          },
        })
      : null,
  );
  const arrivalPulse = useProjectMemoryTargetArrivalPulse(props.environmentId, props.projectId);
  const [initialPulseSeq] = useState(() => arrivalPulse?.seq ?? 0);
  const activePulse =
    arrivalPulse !== null && arrivalPulse.seq > initialPulseSeq ? arrivalPulse : null;
  const isPulseActive = activePulse !== null && activePulse.active;
  const pulseAlt = activePulse !== null && activePulse.seq % 2 === 1;

  const summary = summaryQuery.data;
  const serverUnsupported = isProjectMemoryUnsupportedServerError(summaryQuery.error);
  const fallbackMode = serverConfig?.settings
    ? resolveProjectMemoryMode(serverConfig.settings, props.projectId).mode
    : DEFAULT_PROJECT_MEMORY_MODE;
  const effectiveMode = summary?.mode ?? fallbackMode;
  const revision = summary?.revision ?? 0;
  const activeCount = summary?.activeCount ?? 0;
  const isolationReason = props.isScratchProject
    ? "scratch_project"
    : summary?.access.decision === "blocked"
      ? summary.access.reason
      : null;
  const isIsolated =
    props.isScratchProject ||
    isProjectMemoryAccessIsolated(summary?.access) ||
    summary?.access.reason === "remote_environment";
  // An isolated thread hears nothing from its project, and shows no other thread's warning.
  const noticeAllowed =
    canRead && !props.isScratchProject && summary?.access.decision === "allowed" && !isIsolated;
  const captureNotice = useAtomValue(
    noticeAllowed
      ? projectMemoryEnvironment.captureNotice(props.environmentId, props.projectId)
      : NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const extractionTarget =
    serverConfig === undefined
      ? null
      : projectMemoryExtractionTarget(
          serverConfig,
          resolveProjectSettings(serverConfig.settings, props.projectId).settings
            .textGenerationModelSelection,
          messages,
        );

  const threadRef = { environmentId: props.environmentId, threadId: props.threadId };

  const openMarkdown = () => {
    if (isIsolated) {
      toastManager.add({
        type: "info",
        title: gt`Project memory isolated`,
        description: messages(projectMemoryIsolationReasonLabel(isolationReason)),
      });
      return;
    }
    useRightPanelStore.getState().openProjectMemory(threadRef, {
      environmentId: props.environmentId,
      projectId: props.projectId,
      activeTab: "markdown",
      markdownSubView: "rendered",
    });
  };

  const openGraph = () => {
    if (isIsolated) return;
    useRightPanelStore.getState().openProjectMemory(threadRef, {
      environmentId: props.environmentId,
      projectId: props.projectId,
      activeTab: "graph",
    });
  };

  const statusLabel = serverUnsupported
    ? gt`Update server`
    : isIsolated
      ? isolationReason === "scratch_project"
        ? gt`No project`
        : gt`Guest isolated`
      : effectiveMode === "off"
        ? gt({ context: "project memory mode" })`Off`
        : `v${revision}`;
  // A warning about the last capture is a steady mark on the row, not a toast on every turn.
  const captureNoticeLabel =
    captureNotice === null || !noticeAllowed
      ? null
      : `${messages(projectMemoryCaptureNoticeLabel(captureNotice, extractionTarget))} · ${formatFullTimestamp(captureNotice.at, timestampFormat)}`;

  return (
    <ThreadDetailsSection
      headingId="thread-details-project-memory-heading"
      title={gt`Project memory`}
      showHeading={false}
      separated={false}
    >
      <div className="relative w-full">
        {isPulseActive && activePulse !== null && activePulse.delta > 0 && !isIsolated ? (
          <span
            aria-hidden
            data-project-memory-delta-badge
            className={cn(
              "pointer-events-none absolute -top-2.5 right-14 z-10 rounded-full bg-foreground px-1.5 py-0.5 font-mono text-3xs leading-none font-semibold text-background tabular-nums shadow-sm",
              pulseAlt
                ? "motion-safe:animate-pm-delta-pop-alt"
                : "motion-safe:animate-pm-delta-pop",
            )}
          >
            {`+${activePulse.delta}`}
          </span>
        ) : null}
        <div
          className={cn(
            "group/memory-split flex w-full items-center overflow-hidden rounded-lg border transition-colors",
            isIsolated ? "border-transparent bg-warning/8" : "border-border bg-foreground/[0.03]",
            isPulseActive && !isIsolated
              ? pulseAlt
                ? "motion-safe:animate-pm-target-absorb-alt"
                : "motion-safe:animate-pm-target-absorb"
              : null,
          )}
        >
          <button
            type="button"
            data-thread-details-project-memory
            data-isolated={isIsolated ? "true" : undefined}
            onClick={openMarkdown}
            className={cn(
              "flex h-8 min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2.5 text-left text-xs font-medium text-foreground/85 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isIsolated ? "hover:bg-warning/14" : "hover:bg-accent",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <BookMarkedIcon
                className={cn(
                  THREAD_DETAILS_PANEL_ICON_CLASS,
                  isIsolated ? "text-warning" : "text-foreground/80",
                )}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate font-medium">
                <T>Project memory</T>
              </span>
              {captureNoticeLabel !== null ? (
                <SharedTooltipTrigger
                  label={captureNoticeLabel}
                  render={
                    <TriangleAlertIcon
                      className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, "text-warning")}
                      role="img"
                      aria-label={gt`The last memory capture needs attention`}
                    />
                  }
                />
              ) : null}
            </span>
            <span
              className={cn(
                "flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums transition-colors",
                isPulseActive && !isIsolated
                  ? "font-semibold text-foreground"
                  : "text-muted-foreground",
              )}
            >
              <span>{statusLabel}</span>
              {isIsolated || serverUnsupported ? (
                <LockIcon className="size-3.5 text-warning" aria-hidden />
              ) : effectiveMode !== "off" ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{activeCount}</span>
                </>
              ) : null}
            </span>
          </button>
          {!isIsolated && !serverUnsupported ? (
            <>
              <span className="h-4 w-px shrink-0 bg-border/80" aria-hidden />
              <SharedTooltipTrigger
                label={gt`Open star graph`}
                render={
                  <button
                    type="button"
                    data-thread-details-project-memory-graph
                    onClick={openGraph}
                    aria-label={gt`Open star graph`}
                    className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 px-2 text-2xs font-medium text-foreground/85 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <NetworkIcon className="size-3 text-foreground/80" aria-hidden />
                    <span>
                      <T>Graph</T>
                    </span>
                  </button>
                }
              />
            </>
          ) : null}
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
