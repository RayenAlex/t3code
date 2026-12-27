import { Popover } from "@base-ui/react/popover";
import { Tabs } from "@base-ui/react/tabs";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Database,
  Globe,
  MessagesSquare,
  PanelRight,
  PencilRuler,
  X,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useStore } from "zustand";

import { useComposerDraftStore } from "../../composerDraftStore";
import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { activeWorkflowPaneTab } from "../../components/workflows/workflowPane.logic";
import type { WorkflowsSearch } from "../../components/workflows/WorkflowsPage";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { AppRouter } from "../../router";
import { useProject, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { resolveGeminiQuotaCard } from "../core/geminiQuota";
import { createRunHistory } from "../core/historyDb";
import { latestDockRun, isTerminalRun, timestampMs } from "../core/runStructure";
import { deriveLiveStreamTps } from "../core/outputRate";
import { deriveDockSnapshot, rememberDockRuns } from "../core/threadObserver";
import { panelDefinition as externalWebPanel } from "../panels/external-web";
import { ExternalPanelFrame, ExternalWebSettings } from "../panels/external-web";
import { panelDefinition as dataWorkbenchPanel } from "../panels/data-workbench";
import { panelDefinition as prdDiscussionPanel } from "../prd-discussion/panel/PrdDiscussionDockPanel";
import {
  closeDiscussionShell,
  discussionShellStore,
  openDiscussionShell,
} from "../prd-discussion/store/discussionShellStore";
import { DiscussionShell } from "../prd-discussion/views/DiscussionShell";
import { panelDefinition as prototypeStudioPanel } from "../panels/prototype-studio";
import {
  ComposerStatusMetrics,
  ComposerStatusProgress,
  ComposerTaskPlan,
  panelDefinition as sessionGlancePanel,
} from "../panels/session-glance";
import { PrototypePolicyCapsule } from "../prototype/PrototypePolicyCapsule";
import { PrototypeStudio } from "../prototype/PrototypeStudio";
import { ComposerAnchorPortal } from "./ComposerAnchorPortal";
import {
  setComposerTrayPresence,
  setComposerTraySlot,
  type ComposerTraySlotName,
} from "./composerTraySlots";
import { DockTab, DockTabList } from "./DockTabs";
import { composerMetricKeys, resolveRunnerVisible, runnerProjectKey } from "./dockStore";
import { parseExternalPanelUrl } from "./externalUrl";
import { DockRuntime, dockPreferences, useDockCopy, useDockRuntime } from "./panelContext";
import { ModelPickerPreference } from "../model-picker/ModelPickerPreference";
import { RightRailGeminiQuotaCard } from "./RightRailGeminiQuotaCard";
import { RightRailGlmQuotaSlot } from "./RightRailGlmQuotaSlot";
import { RightRailJarRunnerSlot } from "./RightRailJarRunnerSlot";
import { RightRailTaskPortal, useRightRailGeometry } from "./RightRailTaskSlot";
import { GitPanelSlot } from "../git-panel/GitPanelLauncher";
import type { CustomDockPanelDefinition, ExternalWebPanelConfig, RunSummary } from "./types";

const icons = {
  activity: Activity,
  globe: Globe,
  prototype: PencilRuler,
  discussion: MessagesSquare,
  database: Database,
};
const BUILT_IN_PANELS: readonly CustomDockPanelDefinition[] = [
  sessionGlancePanel,
  prototypeStudioPanel,
  prdDiscussionPanel,
  externalWebPanel,
  dataWorkbenchPanel,
];
const noRef = () => null;
const history = createRunHistory();
const EMPTY_PROVIDERS: readonly ServerProvider[] = [];
const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
const GLANCE = "session-glance";
const EXTERNAL = "external-web";
const PROTOTYPE = "prototype-studio";
const CHIEF_STEWARD = "chief-steward";
const DATA_WORKBENCH = "data-workbench";
const DRAWER = "t3-custom-dock-drawer";
const COMPOSER_STACK = '[data-chat-composer-stack="true"]';

type DockRouteMatch =
  | { readonly surface: "thread"; readonly scope: ScopedThreadRef }
  | {
      readonly surface: "workflow";
      readonly threadId: ThreadId;
      readonly env: EnvironmentId | null;
    };

function resolveWorkflowRouteMatch(
  routeId: string | undefined,
  search: unknown,
): Extract<DockRouteMatch, { readonly surface: "workflow" }> | null {
  if (routeId !== "/_chat/workflows" || typeof search !== "object" || search === null) return null;
  const workflowSearch = search as WorkflowsSearch;
  if (
    workflowSearch.definitions === true ||
    workflowSearch.file !== undefined ||
    workflowSearch.run === undefined
  ) {
    return null;
  }
  const tab = activeWorkflowPaneTab(workflowSearch);
  if (tab === null || !("thread" in tab)) return null;
  const env = tab.env ?? workflowSearch.env;
  return {
    surface: "workflow",
    threadId: ThreadId.make(tab.thread),
    env: env ? EnvironmentId.make(env) : null,
  };
}

function sameDockRouteMatch(a: DockRouteMatch | null, b: DockRouteMatch | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.surface !== b.surface) return false;
  if (a.surface === "thread" && b.surface === "thread") {
    return a.scope.environmentId === b.scope.environmentId && a.scope.threadId === b.scope.threadId;
  }
  if (a.surface === "workflow" && b.surface === "workflow") {
    return a.threadId === b.threadId && a.env === b.env;
  }
  return false;
}

function threadRoute(router: AppRouter) {
  let current: DockRouteMatch | null = null;
  return {
    read() {
      const match = router.state.matches.at(-1);
      const direct = resolveThreadRouteRef(match?.params ?? {});
      const next: DockRouteMatch | null = direct
        ? { surface: "thread", scope: direct }
        : resolveWorkflowRouteMatch(match?.routeId, match?.search);
      if (!sameDockRouteMatch(current, next)) current = next;
      return current;
    },
    subscribe(notify: () => void) {
      return router.subscribe("onResolved", notify);
    },
  };
}

function dockPanels(
  external: readonly ExternalWebPanelConfig[],
): readonly CustomDockPanelDefinition[] {
  if (external.length === 0) return BUILT_IN_PANELS;
  const seen = new Set(BUILT_IN_PANELS.map((panel) => panel.id));
  const panels: CustomDockPanelDefinition[] = [...BUILT_IN_PANELS];
  for (const config of external) {
    if (!config.id || seen.has(config.id) || !parseExternalPanelUrl(config.url)) continue;
    seen.add(config.id);
    panels.push({
      id: config.id,
      title: config.title,
      icon: "globe",
      renderPanel: () => <ExternalPanelFrame config={config} />,
    });
  }
  return panels;
}

function panelTitle(panel: CustomDockPanelDefinition, copy: ReturnType<typeof useDockCopy>) {
  if (panel.id === GLANCE) return copy.glance;
  if (panel.id === EXTERNAL) return copy.external;
  if (panel.id === CHIEF_STEWARD) return copy.stewardTitle;
  if (panel.id === DATA_WORKBENCH) return copy.dataWorkbench;
  return panel.id === PROTOTYPE ? copy.prototypes : panel.title;
}

function openDrawer(id?: string) {
  const dock = dockPreferences.getState();
  if (id !== undefined) dock.setActivePanelId(id);
  dock.setDrawerOpen(true);
}

function openGlance() {
  openDrawer(GLANCE);
}

function closeDrawer() {
  dockPreferences.getState().setDrawerOpen(false);
}

function subscribeDockShortcut(): () => void {
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (
      event.code === "KeyG" &&
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      const dock = dockPreferences.getState();
      dock.setDrawerOpen(!dock.drawerOpen);
    } else if (
      event.key === "Escape" &&
      event.target instanceof Element &&
      !event.target.closest("input,textarea,[contenteditable]")
    ) {
      if (discussionShellStore.getState().open) {
        event.preventDefault();
        closeDiscussionShell();
      } else if (event.target.closest(`#${DRAWER}`)) {
        closeDrawer();
      }
    }
  }
  window.addEventListener("keydown", keydown);
  return () => window.removeEventListener("keydown", keydown);
}

function DockShortcut() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register the dock shortcut while its host is mounted.
  useEffect(subscribeDockShortcut, []);
  return null;
}

function ResizeHandle({ width }: { readonly width: number }) {
  const copy = useDockCopy();
  return (
    <div
      role="separator"
      aria-label={copy.resizeDock}
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={280}
      aria-valuemax={560}
      tabIndex={0}
      className="absolute inset-y-0 -left-1 z-10 w-2 touch-none cursor-col-resize outline-none hover:bg-ring/30 focus-visible:bg-ring/45"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          dockPreferences.getState().setDrawerWidth(window.innerWidth - event.clientX);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        dockPreferences.getState().setDrawerWidth(width + (event.key === "ArrowLeft" ? 16 : -16));
      }}
    />
  );
}

function DockPreferences({ scope }: { readonly scope: ScopedThreadRef | null }) {
  const copy = useDockCopy();
  const enabled = useStore(dockPreferences, (state) => state.composerBarEnabled);
  const visible = useStore(dockPreferences, (state) => state.visibleMetrics);
  const runnerDefaultsSinceMs = useStore(dockPreferences, (state) => state.runnerDefaultsSinceMs);
  const runnerDefaultsSinceMsByEnv = useStore(
    dockPreferences,
    (state) => state.runnerDefaultsSinceMsByEnv,
  );
  const runnerVisibleByProjectKey = useStore(
    dockPreferences,
    (state) => state.runnerVisibleByProjectKey,
  );
  const shell = useQuietThreadShell(scope);
  const project = useProject(
    shell && scope ? scopeProjectRef(scope.environmentId, shell.projectId) : null,
  );
  const runnerProjectId = project ? runnerProjectKey(project) : null;
  const runnerVisible = project
    ? resolveRunnerVisible(
        { runnerDefaultsSinceMs, runnerDefaultsSinceMsByEnv, runnerVisibleByProjectKey },
        project,
      )
    : false;
  return (
    <details className="border-b border-border px-3 py-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">{copy.settings}</summary>
      <div className="mt-3 space-y-3 pb-1">
        <label className="flex items-center gap-2">
          <Checkbox
            checked={enabled}
            onCheckedChange={(checked) => dockPreferences.getState().setComposerBarEnabled(checked)}
          />
          {copy.compactBar}
        </label>
        <ModelPickerPreference />
        {project !== null && runnerProjectId !== null && (
          <label className="flex items-center gap-2">
            <Checkbox
              checked={runnerVisible}
              onCheckedChange={(checked) =>
                dockPreferences.getState().setRunnerVisible(runnerProjectId, checked === true)
              }
            />
            {copy.runnerShowForProject}
          </label>
        )}
        {scope && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => dockPreferences.getState().setThreadCollapsed(threadKey(scope), false)}
          >
            {copy.restoreBar}
          </Button>
        )}
        <fieldset className="flex flex-wrap gap-2.5">
          <legend className="mb-2 font-medium">{copy.metrics}</legend>
          {composerMetricKeys.map((metric) => (
            <label key={metric} className="flex items-center gap-1.5">
              <Checkbox
                checked={visible.includes(metric)}
                onCheckedChange={(checked) => {
                  const dock = dockPreferences.getState();
                  dock.setVisibleMetrics(
                    checked
                      ? [...dock.visibleMetrics, metric]
                      : dock.visibleMetrics.filter((key) => key !== metric),
                  );
                }}
              />
              {copy[metric]}
            </label>
          ))}
        </fieldset>
      </div>
    </details>
  );
}

function drawerBottomInset(width: number) {
  const anchor = document.querySelector(COMPOSER_STACK);
  const bounds = anchor?.getBoundingClientRect();
  if (!bounds || bounds.width === 0 || bounds.right + 12 <= window.innerWidth - width) return 0;
  return Math.max(
    0,
    Math.min(window.innerHeight - 96, Math.ceil(window.innerHeight - bounds.top + 8)),
  );
}

function subscribeDrawerLayout(notify: () => void) {
  const anchor = document.querySelector(COMPOSER_STACK);
  const targets = [anchor, anchor?.parentElement].filter((node): node is Element => node != null);
  const stop = observeResize(targets, notify);
  window.addEventListener("resize", notify);
  return () => {
    stop();
    window.removeEventListener("resize", notify);
  };
}

function DockDrawer({ scope }: { readonly scope: ScopedThreadRef | null }) {
  const copy = useDockCopy();
  const width = useStore(dockPreferences, (state) => state.drawerWidth);
  const bottom = useSyncExternalStore(
    subscribeDrawerLayout,
    () => (scope === null ? 0 : drawerBottomInset(width)),
    () => 0,
  );
  const selected = useStore(dockPreferences, (state) => state.activePanelId);
  const external = useStore(dockPreferences, (state) => state.externalPanels);
  const panels = dockPanels(external);
  const active = panels.find((panel) => panel.id === selected) ?? panels[0];
  const runtime = useDockRuntime();
  return (
    <aside
      id={DRAWER}
      aria-label={copy.dock}
      className="fixed top-0 right-0 z-50 flex max-w-full flex-col border-l border-border bg-card text-card-foreground shadow-2xl [-webkit-app-region:no-drag] wco:top-(--workspace-topbar-height)"
      style={{ width, bottom }}
    >
      <ResizeHandle width={width} />
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <PanelRight className="size-4 shrink-0 text-muted-foreground" />
          {copy.dock}
        </h2>
        <Button size="icon-xs" variant="ghost" aria-label={copy.closeDock} onClick={closeDrawer}>
          <X />
        </Button>
      </header>
      <DockPreferences scope={scope} />
      {active && (
        <Tabs.Root
          value={active.id}
          className="flex min-h-0 flex-1 flex-col"
          onValueChange={(value) => {
            if (typeof value === "string") dockPreferences.getState().setActivePanelId(value);
          }}
        >
          <div className="shrink-0 px-3 pt-3">
            <DockTabList aria-label={copy.dock}>
              {panels.map((panel) => {
                const Icon = icons[panel.icon];
                return (
                  <DockTab key={panel.id} value={panel.id}>
                    <Icon className="size-3.5" />
                    {panelTitle(panel, copy)}
                  </DockTab>
                );
              })}
            </DockTabList>
          </div>
          <Tabs.Panel
            key={active.id}
            value={active.id}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none"
          >
            {runtime.snapshot ? (
              active.renderPanel(runtime.snapshot)
            ) : active.renderIdlePanel ? (
              active.renderIdlePanel()
            ) : active.id !== EXTERNAL && !external.some((panel) => panel.id === active.id) ? (
              <p className="p-4 text-sm text-muted-foreground">
                {scope ? copy.loading : copy.noThread}
              </p>
            ) : active.id === EXTERNAL ? (
              <ExternalWebSettings />
            ) : (
              external
                .filter((panel) => panel.id === active.id)
                .map((config) => <ExternalPanelFrame key={config.id} config={config} />)
            )}
          </Tabs.Panel>
        </Tabs.Root>
      )}
    </aside>
  );
}

function Launcher({
  restore,
  onRestore,
}: {
  readonly restore?: boolean;
  readonly onRestore?: () => void;
}) {
  const copy = useDockCopy();
  return (
    <div className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-border bg-card px-1 py-0.5 shadow-md">
      <Button
        size="sm-pill"
        variant="ghost"
        aria-label={copy.openDock}
        aria-controls={DRAWER}
        onClick={() => openDrawer()}
      >
        <Activity />
        {copy.glance}
      </Button>
      <Button
        size="sm-pill"
        variant="ghost"
        aria-label={copy.stewardDockOpenBtn}
        onClick={() => openDiscussionShell()}
      >
        <MessagesSquare />
        {copy.stewardModeLabel}
      </Button>
      {restore && (
        <Button size="xs" variant="ghost" onClick={onRestore}>
          {copy.restoreBar}
        </Button>
      )}
    </div>
  );
}

const FOOTER_ROW = "@container/dock-bar flex min-h-9 min-w-0 items-center gap-1 px-2.5";
const FOOTER_TRIGGER =
  "group/dock-footer flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-xs text-muted-foreground tabular-nums outline-none hover:text-foreground focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring";
const TRAY_METRICS = "hidden @min-[44rem]/dock-bar:inline-flex";

function ComposerTraySlot({
  shell,
  name,
  className,
}: {
  readonly shell: HTMLElement;
  readonly name: ComposerTraySlotName;
  readonly className: string;
}) {
  return (
    <div
      data-dock-tray-slot={name}
      className={className}
      ref={(element) => setComposerTraySlot(shell, name, element)}
    />
  );
}

function ComposerTrayPresence({
  shell,
  collapsed,
  restore,
}: {
  readonly shell: HTMLElement;
  readonly collapsed: boolean;
  readonly restore: () => void;
}) {
  return (
    <span
      hidden
      ref={() => {
        setComposerTrayPresence(shell, { collapsed, restore });
        return () => setComposerTrayPresence(shell, null);
      }}
    />
  );
}

function TaskPanelHeader({
  title,
  children,
  compact = false,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly compact?: boolean;
}) {
  const { snapshot } = useDockRuntime();
  const steps = snapshot?.plans.steps ?? [];
  const done = steps.filter((step) => step.stage === "Done").length;
  const tone =
    snapshot?.activity.phase === "needs_you"
      ? "bg-warning-foreground/15 text-warning-foreground"
      : done === steps.length
        ? "bg-success-foreground/15 text-success-foreground"
        : "bg-info-foreground/15 text-info-foreground";
  return (
    <header
      className={`flex shrink-0 items-center justify-between gap-2 pt-2.5 pb-1 ${compact ? "px-3" : "px-4"}`}
    >
      <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
        {title}
        {steps.length > 0 && (
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-2xs leading-none font-semibold tabular-nums ${tone}`}
          >
            {done}/{steps.length}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">{children}</div>
    </header>
  );
}

export function CompactBar({
  anchor,
  panel,
  open,
  close,
  tools,
  metrics,
  children,
}: {
  readonly anchor?: HTMLElement | undefined;
  readonly panel?: ReactNode;
  readonly open: () => void;
  readonly close?: (() => void) | undefined;
  readonly tools?: ReactNode;
  readonly metrics?: ReactNode;
  readonly children: ReactNode;
}) {
  const copy = useDockCopy();
  const shell = anchor?.parentElement ?? null;
  return (
    <div data-custom-dock-compact-bar className={FOOTER_ROW}>
      {panel == null ? (
        <button type="button" className={FOOTER_TRIGGER} onClick={open} aria-label={copy.openDock}>
          {children}
        </button>
      ) : (
        <Popover.Root>
          <Popover.Trigger aria-label={copy.openTasks} className={FOOTER_TRIGGER}>
            {children}
            <ChevronUp
              aria-hidden="true"
              className="size-3 shrink-0 opacity-70 group-aria-expanded/dock-footer:rotate-180"
            />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              anchor={anchor}
              side="top"
              sideOffset={10}
              collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
              className="z-[130] w-(--anchor-width) max-w-[calc(100vw-1rem)]"
            >
              <Popover.Popup
                data-custom-dock-task-panel
                className="flex max-h-[min(var(--available-height),55dvh)] min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-xl outline-none"
              >
                <TaskPanelHeader
                  title={<Popover.Title className="truncate">{copy.tasks}</Popover.Title>}
                >
                  <Popover.Close
                    render={<Button variant="ghost" size="icon-xs" />}
                    aria-label={copy.openDock}
                    onClick={open}
                  >
                    <PanelRight aria-hidden="true" />
                  </Popover.Close>
                  <Popover.Close
                    render={<Button variant="ghost" size="icon-xs" />}
                    aria-label={copy.closeTasks}
                  >
                    <ChevronUp aria-hidden="true" />
                  </Popover.Close>
                </TaskPanelHeader>
                <div className="min-h-0 overflow-y-auto overscroll-contain">{panel}</div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      )}
      {shell !== null && (
        <ComposerTraySlot
          shell={shell}
          name="context"
          className="flex min-w-0 shrink-0 items-center gap-1 empty:hidden"
        />
      )}
      {metrics}
      {shell !== null && (
        <ComposerTraySlot
          shell={shell}
          name="safeRecords"
          className="flex shrink-0 items-center empty:hidden"
        />
      )}
      {tools}
      {close && (
        <span className="shrink-0 opacity-65 focus-within:opacity-100 hover:opacity-100">
          <Button variant="ghost-muted" size="icon-xs" aria-label={copy.hideBar} onClick={close}>
            <X aria-hidden="true" />
          </Button>
        </span>
      )}
    </div>
  );
}

function RightRailTaskCard({
  snapshot,
  open,
}: {
  readonly snapshot: NonNullable<ReturnType<typeof useDockRuntime>["snapshot"]>;
  readonly open: () => void;
}) {
  const copy = useDockCopy();
  const [minimized, setMinimized] = useState(false);
  return (
    <>
      <TaskPanelHeader title={<h2 className="truncate">{copy.tasks}</h2>} compact>
        <Button variant="ghost" size="icon-xs" aria-label={copy.openDock} onClick={open}>
          <PanelRight aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={minimized ? copy.openTasks : copy.closeTasks}
          aria-expanded={!minimized}
          onClick={() => setMinimized((value) => !value)}
        >
          {minimized ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
        </Button>
      </TaskPanelHeader>
      {!minimized && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <ComposerTaskPlan snapshot={snapshot} compact />
        </div>
      )}
    </>
  );
}

function RightRailGeminiQuotaSlot({
  scope,
  router,
}: {
  readonly scope: ScopedThreadRef;
  readonly router: AppRouter;
}) {
  const shell = useQuietThreadShell(scope);
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const nowMinute = useNowMinute();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const [refreshing, setRefreshing] = useState(false);

  const draftProvider = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(scope);
    return draft?.modelSelectionExplicit === true ? (draft.activeProvider ?? null) : null;
  });
  const draftModel = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(scope);
    if (draft?.modelSelectionExplicit !== true || !draft.activeProvider) return null;
    return draft.modelSelectionByProvider[draft.activeProvider]?.model ?? null;
  });

  const providerInstanceId =
    draftProvider ?? shell?.providerInstanceId ?? shell?.modelSelection.instanceId ?? null;
  const model =
    (draftProvider !== null && draftProvider === providerInstanceId ? draftModel : null) ??
    (shell?.modelSelection.instanceId === providerInstanceId ? shell.modelSelection.model : null);

  const providers = providersByEnvironment.get(scope.environmentId) ?? EMPTY_PROVIDERS;
  const sources =
    serverConfigs.get(scope.environmentId)?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const now = Date.parse(`${nowMinute}:00Z`);
  const card = resolveGeminiQuotaCard({
    providerInstanceId,
    model,
    providers,
    sources,
    now,
  });
  if (!card) return null;

  return (
    <RightRailGeminiQuotaCard
      card={card}
      now={now}
      refreshing={refreshing}
      onRefresh={() => {
        if (refreshing) return;
        setRefreshing(true);
        void refreshProviders({
          environmentId: scope.environmentId,
          input: { instanceId: card.instanceId },
        }).finally(() => setRefreshing(false));
      }}
      onOpenUsage={() => {
        void router.navigate({ to: "/usage" });
      }}
    />
  );
}

const IDLE_DOCK_RUNTIME = {
  snapshot: null,
  runOrdinal: null,
  runStartedAtMs: null,
  cwd: undefined,
} as const;

function DockSurfaces({
  router,
  scope,
  workflow,
  composer,
  drawer,
  collapsed,
  rightRail,
}: {
  readonly router: AppRouter;
  readonly scope: ScopedThreadRef | null;
  readonly workflow: boolean;
  readonly composer: boolean;
  readonly drawer: boolean;
  readonly collapsed: boolean;
  readonly rightRail: ReturnType<typeof useRightRailGeometry>;
}) {
  const copy = useDockCopy();
  const { snapshot } = useDockRuntime();
  const taskSnapshot = workflow || snapshot?.plans.todoStatus === "provided" ? snapshot : null;
  const restore = useStableCallback(() => {
    const dock = dockPreferences.getState();
    dock.setComposerBarEnabled(true);
    if (scope) dock.setThreadCollapsed(threadKey(scope), false);
  });
  return (
    <>
      <DockShortcut />
      {scope && <GitPanelSlot key={`git:${threadKey(scope)}`} scope={scope} />}
      {rightRail && scope && (
        <RightRailTaskPortal geometry={rightRail}>
          {taskSnapshot && (
            <section
              data-custom-dock-right-tasks="inline"
              className="dropdown-glass pointer-events-auto flex min-h-0 shrink flex-col overflow-hidden rounded-2xl border border-border/75 bg-card/95 text-card-foreground shadow-sm"
            >
              <RightRailTaskCard snapshot={taskSnapshot} open={openGlance} />
            </section>
          )}
          <div className="flex min-h-0 shrink-[3] flex-col gap-3 overflow-y-auto overscroll-contain empty:hidden">
            <RightRailGlmQuotaSlot scope={scope} />
            <RightRailGeminiQuotaSlot scope={scope} router={router} />
            <RightRailJarRunnerSlot key={threadKey(scope)} scope={scope} />
          </div>
        </RightRailTaskPortal>
      )}
      {scope && <PrototypeStudio key={threadKey(scope)} scope={scope} />}
      <DiscussionShell router={router} />
      <ComposerAnchorPortal
        threadActive={scope !== null && composer}
        fallback={<Launcher restore={collapsed} onRestore={restore} />}
      >
        {(anchor) => (
          <>
            <ComposerTrayPresence
              shell={anchor.parentElement ?? anchor}
              collapsed={collapsed}
              restore={restore}
            />
            {collapsed ? null : (
              <CompactBar
                anchor={anchor}
                open={openGlance}
                panel={
                  rightRail === null && taskSnapshot ? (
                    <ComposerTaskPlan snapshot={taskSnapshot} />
                  ) : null
                }
                close={
                  scope
                    ? () => dockPreferences.getState().setThreadCollapsed(threadKey(scope), true)
                    : undefined
                }
                metrics={<ComposerStatusMetrics className={TRAY_METRICS} />}
                tools={scope ? <PrototypePolicyCapsule scope={scope} /> : undefined}
              >
                {snapshot ? (
                  <ComposerStatusProgress />
                ) : (
                  <span className="py-1 text-xs text-muted-foreground">{copy.loading}</span>
                )}
              </CompactBar>
            )}
          </>
        )}
      </ComposerAnchorPortal>
      {(scope === null || !composer) && !drawer && (
        <div className="fixed right-4 bottom-4 z-40">
          <Launcher restore={scope !== null} onRestore={restore} />
        </div>
      )}
      {drawer && <DockDrawer scope={scope} />}
    </>
  );
}

interface DockThreadSample {
  readonly scopeKey: string;
  readonly snapshot: ReturnType<typeof deriveDockSnapshot>;
  readonly runOrdinal: number | null;
  readonly runStartedAtMs: number | null;
  readonly worktreePath: string | null;
}

interface DockThreadSampleStore {
  readonly subscribe: (notify: () => void) => () => void;
  readonly read: () => DockThreadSample | null;
}

const NO_DOCK_THREAD_STORE: DockThreadSampleStore = {
  subscribe: () => () => undefined,
  read: () => null,
};

const dockThreadSampleStores = new Map<string, DockThreadSampleStore>();

function getDockThreadSampleStore(scope: ScopedThreadRef): DockThreadSampleStore {
  const scopeKey = threadKey(scope);
  const existing = dockThreadSampleStores.get(scopeKey);
  if (existing !== undefined) return existing;

  let current: DockThreadSample | null = null;
  let cached: readonly RunSummary[] = [];
  let subscribers = 0;
  let keep = false;
  let unsubscribeAtom: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const atom = environmentThreadDetails.quietThreadAtom(scope);

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const update = (value: EnvironmentThreadStructure | null) => {
    const projection = value?.projection;
    if (!projection) {
      if (current !== null) {
        current = null;
        emit();
      }
      return;
    }
    const fullProjection = appAtomRegistry.get(
      environmentThreadDetails.threadAtom(scope),
    )?.projection;
    const snapshot = deriveDockSnapshot(
      fullProjection ?? projection,
      scope,
      toServerClock(scope.environmentId, Date.now()),
      cached,
    );
    const run = latestDockRun(projection);
    current = {
      scopeKey,
      snapshot,
      runOrdinal: run?.ordinal ?? null,
      runStartedAtMs:
        run && !isTerminalRun(run) ? timestampMs(run.workStartedAt ?? run.startedAt) : null,
      worktreePath: projection.thread.worktreePath,
    };
    rememberDockRuns(history, scope, projection.runs, snapshot.recentRuns);
    emit();
  };

  const store: DockThreadSampleStore = {
    read: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify);
      subscribers += 1;
      if (subscribers === 1) {
        keep = true;
        unsubscribeAtom = appAtomRegistry.subscribe(atom, update, { immediate: true });
        void history
          .list(scope)
          .then((rows) => {
            if (!keep || rows.length === 0) return;
            cached = rows;
            update(appAtomRegistry.get(atom));
          })
          .catch(() => {});
      }
      return () => {
        listeners.delete(notify);
        subscribers -= 1;
        if (subscribers === 0) {
          keep = false;
          unsubscribeAtom?.();
          unsubscribeAtom = null;
          dockThreadSampleStores.delete(scopeKey);
        }
      };
    },
  };
  dockThreadSampleStores.set(scopeKey, store);
  return store;
}

function DockThread({
  scope,
  active,
  children,
}: {
  readonly scope: ScopedThreadRef | null;
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const activeScope = active ? scope : null;
  const activeScopeKey = activeScope ? threadKey(activeScope) : null;
  const shell = useQuietThreadShell(activeScope);
  const project = useProject(
    shell && activeScope ? scopeProjectRef(activeScope.environmentId, shell.projectId) : null,
  );
  const sampleStore = activeScope ? getDockThreadSampleStore(activeScope) : NO_DOCK_THREAD_STORE;
  const sampled = useSyncExternalStore(sampleStore.subscribe, sampleStore.read, noRef);
  const currentSampled =
    activeScopeKey !== null && sampled?.scopeKey === activeScopeKey ? sampled : null;
  const readLiveTps = (nowMs: number) => {
    if (activeScope === null) return null;
    const runStartedAtMs = currentSampled?.runStartedAtMs ?? null;
    if (runStartedAtMs === null) return null;
    const live = appAtomRegistry.get(environmentThreadDetails.threadAtom(activeScope));
    return deriveLiveStreamTps({
      projection: live?.projection ?? null,
      runId: currentSampled?.snapshot.currentRun?.runId ?? null,
      runStartedAtMs,
      providerProgress: currentSampled?.snapshot.liveOutputProgress ?? null,
      serverNowMs: toServerClock(activeScope.environmentId, nowMs),
      environmentId: activeScope.environmentId,
    });
  };
  return (
    <DockRuntime
      value={
        activeScope === null
          ? IDLE_DOCK_RUNTIME
          : {
              environmentId: activeScope.environmentId,
              snapshot: currentSampled?.snapshot ?? null,
              runOrdinal: currentSampled?.runOrdinal ?? null,
              runStartedAtMs: currentSampled?.runStartedAtMs ?? null,
              cwd: currentSampled?.worktreePath ?? project?.workspaceRoot,
              readLiveTps,
            }
      }
    >
      {children}
    </DockRuntime>
  );
}

function DockHostView({ router }: { readonly router: AppRouter }) {
  const [route] = useState(() => threadRoute(router));
  const routeMatch = useSyncExternalStore(route.subscribe, route.read, noRef);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const scope =
    routeMatch === null
      ? null
      : routeMatch.surface === "thread"
        ? routeMatch.scope
        : (() => {
            const environmentId =
              routeMatch.env ?? primaryEnvironmentId ?? connectedEnvironmentIds[0] ?? null;
            return environmentId ? scopeThreadRef(environmentId, routeMatch.threadId) : null;
          })();
  const drawer = useStore(dockPreferences, (state) => state.drawerOpen);
  const composer = useStore(dockPreferences, (state) => state.composerBarEnabled);
  const collapsed = useStore(dockPreferences, (state) =>
    scope ? state.collapsedByThreadKey[threadKey(scope)] === true : false,
  );
  const rightRail = useRightRailGeometry(scope !== null, routeMatch?.surface === "workflow");
  const observeThread =
    scope !== null && (drawer || (composer && !collapsed) || rightRail !== null);
  return (
    <DockThread scope={scope} active={observeThread}>
      <DockSurfaces
        router={router}
        scope={scope}
        workflow={routeMatch?.surface === "workflow"}
        drawer={drawer}
        composer={composer}
        collapsed={collapsed}
        rightRail={rightRail}
      />
    </DockThread>
  );
}

export function CustomDockHost({ router }: { readonly router: AppRouter }) {
  const copy = useDockCopy();
  const [generation, setGeneration] = useState(0);
  return (
    <RenderErrorBoundary
      key={generation}
      fallback={
        <div className="fixed right-4 bottom-4 z-50">
          <Button
            size="sm-pill"
            variant="outline"
            onClick={() => {
              closeDrawer();
              setGeneration((value) => value + 1);
            }}
          >
            {copy.recover}
          </Button>
        </div>
      }
    >
      <DockHostView router={router} />
    </RenderErrorBoundary>
  );
}
