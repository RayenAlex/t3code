import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE,
  type ProjectMemoryThreadCaptureApplied,
} from "@t3tools/client-runtime/project-memory";
import {
  PROJECT_MEMORY_CATEGORIES,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import {
  PROJECT_MEMORY_CATEGORY_SHORT_LABELS,
  projectMemoryEnvironment,
} from "../../state/projectMemory";
import { notifyProjectMemoryTargetArrived } from "../../state/projectMemoryMotion";

const DONE_HOLD_MS = 820;
const MAGNET_FLIGHT_DURATION_MS = 600;
const COLLAPSED_PULSE_DURATION_MS = 680;

interface TargetResolution {
  readonly element: HTMLElement;
  readonly kind: "sidebar" | "collapsed";
}

function isElementVisibleInViewport(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  if (
    rect.right <= 0 ||
    rect.left >= window.innerWidth ||
    rect.bottom <= 0 ||
    rect.top >= window.innerHeight
  ) {
    return false;
  }
  const style = window.getComputedStyle(element);
  if (style.visibility === "hidden" || style.display === "none") return false;
  if (Number.parseFloat(style.opacity) <= 0.1) return false;
  return true;
}

function resolveMagnetTargetElement(): TargetResolution | null {
  const sidebarEl = document.querySelector<HTMLElement>("[data-thread-details-project-memory]");
  if (sidebarEl && isElementVisibleInViewport(sidebarEl)) {
    return { element: sidebarEl, kind: "sidebar" };
  }
  const collapsedCandidates = document.querySelectorAll<HTMLElement>(
    "[data-project-memory-collapsed-target], [data-right-panel-toggle]",
  );
  for (const candidate of collapsedCandidates) {
    if (isElementVisibleInViewport(candidate)) {
      return { element: candidate, kind: "collapsed" };
    }
  }
  return null;
}

function pulseCollapsedTarget(element: HTMLElement): void {
  if (typeof element.animate !== "function") return;
  element.animate(
    [
      {
        transform: "scale(1.08)",
        boxShadow: "0 0 0 0 color-mix(in srgb, var(--foreground) 32%, transparent)",
      },
      {
        transform: "scale(1)",
        boxShadow: "0 0 0 8px transparent",
      },
    ],
    {
      duration: COLLAPSED_PULSE_DURATION_MS,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      iterations: 1,
    },
  );
}

function launchMagnetFlight(input: {
  readonly fromRect: DOMRect;
  readonly target: TargetResolution;
  readonly label: string;
  readonly onArrive: () => void;
}): () => void {
  const endRect = input.target.element.getBoundingClientRect();
  const startX = input.fromRect.left + input.fromRect.width / 2;
  const startY = input.fromRect.top + input.fromRect.height / 2;
  const endX = endRect.left + endRect.width / 2;
  const endY = endRect.top + endRect.height / 2;
  const controlX = startX + (endX - startX) * 0.56;
  const controlY = Math.min(startY, endY) - 30;

  const layer = document.createElement("div");
  layer.style.position = "fixed";
  layer.style.inset = "0";
  layer.style.pointerEvents = "none";
  layer.style.overflow = "hidden";
  layer.style.zIndex = "60";
  layer.setAttribute("aria-hidden", "true");

  const pill = document.createElement("div");
  pill.textContent = input.label;
  pill.style.position = "fixed";
  pill.style.left = "0";
  pill.style.top = "0";
  pill.style.padding = "3px 10px";
  pill.style.borderRadius = "999px";
  pill.style.background = "var(--foreground)";
  pill.style.color = "var(--background)";
  pill.style.fontSize = "11px";
  pill.style.fontWeight = "600";
  pill.style.whiteSpace = "nowrap";
  pill.style.boxShadow = "0 4px 14px color-mix(in srgb, var(--foreground) 26%, transparent)";
  pill.style.willChange = "transform, opacity";
  pill.style.transform = `translate(${startX}px, ${startY}px) translate(-50%, -50%)`;

  layer.appendChild(pill);
  document.body.appendChild(layer);

  let rafId = 0;
  let cancelled = false;
  const startTime = performance.now();

  const step = (now: number) => {
    if (cancelled) return;
    const p = Math.min(1, (now - startTime) / MAGNET_FLIGHT_DURATION_MS);
    const e = p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
    const u = 1 - e;
    const x = u * u * startX + 2 * u * e * controlX + e * e * endX;
    const y = u * u * startY + 2 * u * e * controlY + e * e * endY;
    const scale = 1 - 0.48 * e * e;
    const opacity = p > 0.8 ? Math.max(0, 1 - (p - 0.8) / 0.2) : 1;
    pill.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${scale})`;
    pill.style.opacity = String(opacity);
    if (p < 1) {
      rafId = window.requestAnimationFrame(step);
    } else {
      layer.remove();
      input.onArrive();
    }
  };

  rafId = window.requestAnimationFrame(step);

  return () => {
    cancelled = true;
    if (rafId !== 0) {
      window.cancelAnimationFrame(rafId);
    }
    layer.remove();
  };
}

function ProjectMemoryEventSubscriber(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  // Keeps the live event stream mounted even when the right thread details panel is collapsed.
  useAtomValue(
    projectMemoryEnvironment.eventsSubscription({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        threadId: props.threadId,
      },
    }),
  );
  return null;
}

function ProjectMemoryDoneCapsule(props: {
  readonly applied: ProjectMemoryThreadCaptureApplied;
  readonly environmentId: EnvironmentId;
  readonly onComplete: (seq: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const flyLabel = gt`+${{ count: props.applied.addedCount }} memory`;
  const seq = props.applied.seq;
  const delta = props.applied.addedCount;
  const environmentId = props.environmentId;
  const projectId = props.applied.projectId;
  const onComplete = props.onComplete;

  const attachFlight = (capsuleEl: HTMLDivElement | null) => {
    if (!capsuleEl) return;
    let cancelFlight: (() => void) | null = null;

    const finishArrival = (target: TargetResolution | null) => {
      onComplete(seq);
      if (target?.kind === "collapsed") {
        pulseCollapsedTarget(target.element);
      } else {
        notifyProjectMemoryTargetArrived({ environmentId, projectId, delta });
      }
    };

    const holdTimer = window.setTimeout(() => {
      const reducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const target = resolveMagnetTargetElement();

      if (reducedMotion || !target) {
        finishArrival(target);
        return;
      }

      capsuleEl.dataset.projectMemoryDockCapsule = "absorbing";
      const fromRect = capsuleEl.getBoundingClientRect();
      cancelFlight = launchMagnetFlight({
        fromRect,
        target,
        label: flyLabel,
        onArrive: () => finishArrival(target),
      });
    }, DONE_HOLD_MS);

    return () => {
      window.clearTimeout(holdTimer);
      cancelFlight?.();
    };
  };

  return (
    <div className="flex justify-end pb-1.5">
      <div
        ref={attachFlight}
        role="status"
        aria-live="polite"
        data-project-memory-dock-capsule="done"
        className="relative inline-flex translate-x-0 scale-100 items-center gap-1.5 overflow-hidden rounded-full border border-foreground/25 bg-secondary px-3 py-1 text-xs font-medium text-foreground opacity-100 shadow-sm transition-all duration-200 data-[project-memory-dock-capsule=absorbing]:translate-x-6 data-[project-memory-dock-capsule=absorbing]:scale-75 data-[project-memory-dock-capsule=absorbing]:opacity-0"
      >
        <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden />
        <span className="tabular-nums">
          {gt`${plural(
            { count: props.applied.addedCount },
            {
              one: part`Captured ${{ count: props.applied.addedCount }} project memory item`,
              other: part`Captured ${{ count: props.applied.addedCount }} project memory items`,
            },
          )}`}
        </span>
        <span className="inline-flex items-center gap-1 font-mono text-3xs tabular-nums">
          {PROJECT_MEMORY_CATEGORIES.map((category) => {
            const count = props.applied.categoryCounts[category];
            if (count <= 0) return null;
            return (
              <span
                key={category}
                className="rounded bg-foreground/12 px-1.5 py-0.5 text-foreground"
              >
                {`+${count} ${messages(PROJECT_MEMORY_CATEGORY_SHORT_LABELS[category])}`}
              </span>
            );
          })}
        </span>
      </div>
    </div>
  );
}

export function ProjectMemoryDockCapsule(props: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly mode: ProjectMemoryMode;
}) {
  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(props.environmentId));
  const active = props.enabled && canRead && props.mode !== "off";

  const liveState = useAtomValue(
    projectMemoryEnvironment.threadLiveState(props.environmentId, props.threadId),
  );
  const resolvedLive = active ? liveState : EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE;
  const [initialAppliedSeq] = useState(() => resolvedLive.lastApplied?.seq ?? 0);
  const [dismissedSeq, setDismissedSeq] = useState(initialAppliedSeq);

  const pendingApplied: ProjectMemoryThreadCaptureApplied | null =
    resolvedLive.lastApplied !== null &&
    resolvedLive.lastApplied.addedCount > 0 &&
    resolvedLive.lastApplied.seq > initialAppliedSeq &&
    resolvedLive.lastApplied.seq > dismissedSeq
      ? resolvedLive.lastApplied
      : null;

  const isRecording = pendingApplied === null && resolvedLive.recordingRunId !== null;
  const handleComplete = (seq: number) => {
    setDismissedSeq((current) => (current < seq ? seq : current));
  };

  if (!active) {
    return null;
  }

  return (
    <>
      <ProjectMemoryEventSubscriber
        environmentId={props.environmentId}
        projectId={props.projectId}
        threadId={props.threadId}
      />
      {pendingApplied !== null ? (
        <ProjectMemoryDoneCapsule
          key={pendingApplied.seq}
          applied={pendingApplied}
          environmentId={props.environmentId}
          onComplete={handleComplete}
        />
      ) : isRecording ? (
        <div className="flex justify-end pb-1.5">
          <div
            role="status"
            aria-live="polite"
            data-project-memory-dock-capsule="recording"
            className="pm-dock-recording-shimmer relative inline-flex items-center gap-1.5 overflow-hidden rounded-full border border-foreground/15 bg-secondary px-3 py-1 text-xs font-medium text-foreground shadow-sm"
          >
            <span
              className="size-1.5 shrink-0 rounded-full bg-foreground motion-safe:animate-pm-dot-pulse"
              aria-hidden
            />
            <span>
              <T>Capturing project memory in background…</T>
            </span>
          </div>
        </div>
      ) : null}
    </>
  );
}
