import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AgyMonitorErrorReason,
  type AgyMonitorStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  ChevronDown,
  ExternalLink,
  Gauge,
  Globe,
  Play,
  Plus,
  RotateCw,
  Square,
  Trash2,
} from "lucide-react";
import { useId, useRef, useState } from "react";
import { useStore } from "zustand";

import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import en from "../copy/en.json";
import { parseExternalPanelUrl } from "../host/externalUrl";
import { dockPreferences, useDockCopy, useDockRuntime } from "../host/panelContext";
import type {
  CustomDockPanelDefinition,
  CustomDockThreadSnapshot,
  ExternalWebPanelConfig,
} from "../host/types";

export const AGY_MONITOR_PANEL_ID = "agy-monitor";

const FALSE_ATOM = Atom.make(false);
const IDLE_AGY_STATUS_ATOM = Atom.make(
  AsyncResult.initial<AgyMonitorStatus | null, never>(false),
).pipe(Atom.withLabel("web:custom-dock:agy-monitor:idle"));

const agyMonitorStatusAtom = Atom.family((key: string) => {
  const [environmentId, port, customPath] = JSON.parse(key) as [EnvironmentId, number, string];
  return Atom.make(
    Effect.callback<AgyMonitorStatus | null>((resume) => {
      const cancellation = new AbortController();
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.agyMonitorStatus,
        { environmentId, input: buildStatusInput(port, customPath) },
        { signal: cancellation.signal },
      ).then((exit) => {
        if (cancellation.signal.aborted) return;
        resume(Effect.succeed(exit._tag === "Success" ? exit.value : null));
      });
      return Effect.sync(() => {
        cancellation.abort();
      });
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web:custom-dock:agy-monitor:${key}`));
});

function preferredLoopbackUrl(port: number): string {
  const hostname = globalThis.location?.hostname === "localhost" ? "localhost" : "127.0.0.1";
  return `http://${hostname}:${port}/`;
}

function effectiveUrlPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function isAgyMonitorTarget(
  config: ExternalWebPanelConfig,
  url: URL | null,
  configuredPort: number,
): boolean {
  if (config.id === AGY_MONITOR_PANEL_ID) return true;
  if (!url || url.protocol !== "http:") return false;
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return false;
  return effectiveUrlPort(url) === configuredPort;
}

function formatAgyMonitorError(
  reason: AgyMonitorErrorReason | null | undefined,
  port: number,
  copy: ReturnType<typeof useDockCopy>,
): string | null {
  switch (reason) {
    case "not_found":
      return copy.agyMonitorErrNotFound;
    case "invalid_path":
      return copy.agyMonitorErrInvalidPath;
    case "port_in_use":
      return copy.agyMonitorErrPortInUse.replace("{port}", String(port));
    case "exit_before_ready":
      return copy.agyMonitorErrExit.replace("{port}", String(port));
    case "timeout":
      return copy.agyMonitorErrTimeout.replace("{port}", String(port));
    case "spawn_failed":
      return copy.agyMonitorErrSpawn;
    default:
      return null;
  }
}

function buildStatusInput(port: number, customPath: string) {
  const trimmedPath = customPath.trim();
  return {
    port,
    ...(trimmedPath ? { standalonePath: trimmedPath } : {}),
  };
}

function useAgyMonitorController(enabled: boolean, overridePort?: number) {
  const copy = useDockCopy();
  const { snapshot } = useDockRuntime();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = snapshot?.threadMeta.environmentId ?? primaryEnvironmentId;
  const configuredPort = useStore(dockPreferences, (state) => state.agyMonitorPort);
  const customPath = useStore(dockPreferences, (state) => state.agyMonitorPath);
  const port = overridePort ?? configuredPort;

  const canRead = useAtomValue(
    enabled && environmentId !== null
      ? serverEnvironment.agyMonitorStatus.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const canOperate = useAtomValue(
    enabled && environmentId !== null
      ? serverEnvironment.startAgyMonitor.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const startServer = useAtomCommand(serverEnvironment.startAgyMonitor);
  const stopServer = useAtomCommand(serverEnvironment.stopAgyMonitor);

  const trimmedPath = customPath.trim();
  const targetKey =
    environmentId !== null ? JSON.stringify([environmentId, port, trimmedPath]) : null;
  const statusAtom =
    enabled && canRead && targetKey !== null
      ? agyMonitorStatusAtom(targetKey)
      : IDLE_AGY_STATUS_ATOM;
  const queriedStatusResult = useAtomValue(statusAtom);
  const refreshStatusAtom = useAtomRefresh(statusAtom);
  const queriedStatus = AsyncResult.getOrElse(queriedStatusResult, () => null);
  const [actionState, setActionState] = useState<{
    readonly key: string;
    readonly status: AgyMonitorStatus | null;
    readonly rpcError: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);

  const activeOverride =
    enabled && targetKey !== null && actionState?.key === targetKey ? actionState : null;
  const status = activeOverride ? activeOverride.status : enabled ? queriedStatus : null;
  const rpcError = activeOverride ? activeOverride.rpcError : null;

  function openPanelTab(targetPort: number) {
    const dock = dockPreferences.getState();
    const existing = dock.externalPanels.find((panel) => panel.id === AGY_MONITOR_PANEL_ID);
    dock.upsertExternalPanel({
      id: AGY_MONITOR_PANEL_ID,
      title: existing?.title ?? copy.agyMonitorTitle,
      url: preferredLoopbackUrl(targetPort),
      sendReadonlySnapshot: existing?.sendReadonlySnapshot ?? false,
    });
    dock.setActivePanelId(AGY_MONITOR_PANEL_ID);
    dock.setDrawerOpen(true);
  }

  async function start(options: { readonly openAfter: boolean; readonly onStarted?: () => void }) {
    if (environmentId === null || targetKey === null || !canOperate || busy !== null) return;
    setBusy("start");
    setActionState((prev) =>
      prev?.key === targetKey ? { key: targetKey, status: prev.status, rpcError: null } : prev,
    );
    const exit = await startServer({
      environmentId,
      input: buildStatusInput(port, customPath),
    });
    setBusy(null);
    if (exit._tag === "Failure") {
      if (!isAtomCommandInterrupted(exit)) {
        const message =
          thrownErrorMessage(squashAtomCommandFailure(exit), m) ?? copy.agyMonitorErrSpawn;
        setActionState((prev) => ({
          key: targetKey,
          status: prev?.key === targetKey ? prev.status : queriedStatus,
          rpcError: message,
        }));
      }
      return;
    }
    setActionState({ key: targetKey, status: exit.value, rpcError: null });
    appAtomRegistry.refresh(agyMonitorStatusAtom(targetKey));
    if (exit.value.status === "running") {
      options.onStarted?.();
      if (options.openAfter) openPanelTab(exit.value.port);
    }
  }

  async function stop(envId: EnvironmentId | null = environmentId) {
    if (envId === null || !canOperate || busy !== null) return;
    const stopKey = JSON.stringify([envId, port, trimmedPath]);
    setBusy("stop");
    setActionState((prev) =>
      prev?.key === stopKey ? { key: stopKey, status: prev.status, rpcError: null } : prev,
    );
    const exit = await stopServer({ environmentId: envId, input: { port } });
    setBusy(null);
    if (exit._tag === "Failure") {
      if (!isAtomCommandInterrupted(exit)) {
        const message =
          thrownErrorMessage(squashAtomCommandFailure(exit), m) ?? copy.agyMonitorErrSpawn;
        setActionState((prev) => ({
          key: stopKey,
          status: prev?.key === stopKey ? prev.status : queriedStatus,
          rpcError: message,
        }));
      }
      return;
    }
    setActionState({ key: stopKey, status: exit.value, rpcError: null });
    appAtomRegistry.refresh(agyMonitorStatusAtom(stopKey));
  }

  function refresh() {
    if (environmentId === null || targetKey === null || !canRead) return;
    setActionState(null);
    refreshStatusAtom();
  }

  const errorMessage =
    rpcError ?? formatAgyMonitorError(status?.errorReason, status?.port ?? port, copy);

  return {
    environmentId,
    canRead,
    canOperate,
    status,
    busy,
    port,
    customPath,
    errorMessage,
    refresh,
    start,
    stop,
    openPanelTab,
  };
}

function readonlyMetrics(snapshot: CustomDockThreadSnapshot) {
  const run = snapshot.currentRun;
  return {
    contextWindow: snapshot.contextWindow,
    phase: snapshot.activity.phase,
    currentRun: run && {
      status: run.status,
      elapsedMs: run.elapsedMs,
      waitingUserMs: run.waitingUserMs,
      toolMs: run.toolMs,
      tokenUsage: run.tokenUsage,
      cacheHitRate: run.cacheHitRate,
      turnAvgOutputTps: run.turnAvgOutputTps,
      activeOutputTps: run.activeOutputTps,
    },
    todo: {
      status: snapshot.plans.todoStatus,
      done: snapshot.plans.steps.filter((step) => step.stage === "Done").length,
      total: snapshot.plans.steps.length,
      referenceEtaMs: snapshot.plans.referenceEtaMs,
    },
  };
}

export function ExternalPanelFrame({ config }: { readonly config: ExternalWebPanelConfig }) {
  const copy = useDockCopy();
  const { snapshot } = useDockRuntime();
  const configuredPort = useStore(dockPreferences, (state) => state.agyMonitorPort);
  const url = parseExternalPanelUrl(config.url);
  const isAgyMonitor = isAgyMonitorTarget(config, url, configuredPort);
  const targetPort = url ? effectiveUrlPort(url) : configuredPort;
  const agy = useAgyMonitorController(isAgyMonitor, targetPort);

  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const lastSendRef = useRef(-Infinity);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<CustomDockThreadSnapshot | null>(null);
  const href = isAgyMonitor ? undefined : url?.href;

  const clearPendingSend = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
  };

  const bindFrame = (iframe: HTMLIFrameElement | null) => {
    if (iframe === null) return;
    if (!config.sendReadonlySnapshot || !snapshot || !href || loadedUrl !== href) {
      clearPendingSend();
    } else {
      const send = (targetSnapshot: CustomDockThreadSnapshot) => {
        const recipient = iframe.contentWindow;
        if (!recipient) return;
        recipient.postMessage(
          {
            protocol: "t3-custom-dock/1",
            type: "snapshot",
            payload: readonlyMetrics(targetSnapshot),
          },
          "*",
        );
        lastSendRef.current = performance.now();
      };
      const remaining = 500 - (performance.now() - lastSendRef.current);
      if (remaining <= 0) {
        clearPendingSend();
        send(snapshot);
      } else {
        pendingRef.current = snapshot;
        if (timerRef.current === null) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            const pending = pendingRef.current;
            pendingRef.current = null;
            if (pending) send(pending);
          }, remaining);
        }
      }
    }
    return () => {
      queueMicrotask(() => {
        if (!iframe.isConnected) clearPendingSend();
      });
    };
  };
  if (!url) return <p className="p-3 text-xs text-destructive-foreground">{copy.invalidUrl}</p>;

  const running = agy.status?.status === "running";
  return (
    <div className="flex h-full min-h-56 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-2">
        <p
          className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
          aria-label={url.origin}
        >
          {url.origin}
        </p>
        {isAgyMonitor ? (
          <>
            {running ? (
              <>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={copy.agyMonitorReload}
                  onClick={() => void agy.refresh()}
                >
                  <RotateCw />
                </Button>
                {agy.status?.managed && agy.canOperate ? (
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={agy.busy !== null}
                    onClick={() => void agy.stop()}
                  >
                    <Square />
                    {agy.busy === "stop" ? copy.agyMonitorStopping : copy.agyMonitorStop}
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                size="compact"
                variant="outline"
                disabled={!agy.canOperate || agy.busy !== null}
                onClick={() => void agy.start({ openAfter: false })}
              >
                <Play />
                {agy.busy === "start" ? copy.agyMonitorStarting : copy.agyMonitorStart}
              </Button>
            )}
          </>
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={copy.agyMonitorReload}
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            <RotateCw />
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={copy.openOutside}
          render={<a href={url.href} target="_blank" rel="noreferrer noopener" />}
        >
          <ExternalLink />
        </Button>
      </div>
      {isAgyMonitor ? (
        running ? (
          <div
            data-agy-monitor-isolated-panel
            className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
          >
            <Gauge aria-hidden="true" className="size-7 text-primary" />
            <p className="text-sm font-medium">
              {copy.agyMonitorRunning.replace("{port}", String(agy.status?.port ?? targetPort))}
            </p>
            <p className="max-w-xs text-xs text-muted-foreground">
              {copy.agyMonitorIsolatedNotice.replace("{origin}", url.origin)}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                size="sm"
                render={<a href={url.href} target="_blank" rel="noreferrer noopener" />}
              >
                <ExternalLink />
                {copy.agyMonitorOpenExternal}
              </Button>
              {agy.status?.managed && agy.canOperate ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={agy.busy !== null}
                  onClick={() => void agy.stop()}
                >
                  <Square />
                  {agy.busy === "stop" ? copy.agyMonitorStopping : copy.agyMonitorStop}
                </Button>
              ) : null}
            </div>
            <p className="text-2xs text-muted-foreground">
              {agy.status?.managed ? copy.agyMonitorManagedProcess : copy.agyMonitorExternalProcess}
            </p>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <Gauge aria-hidden="true" className="size-7 text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {copy.agyMonitorFrameOffline.replace("{port}", String(targetPort))}
            </p>
            <Button
              size="sm"
              disabled={!agy.canOperate || agy.busy !== null}
              onClick={() => void agy.start({ openAfter: false })}
            >
              <Play />
              {agy.busy === "start" ? copy.agyMonitorStarting : copy.agyMonitorStart}
            </Button>
            {!agy.canOperate && agy.environmentId !== null ? (
              <p className="text-xs text-muted-foreground">{copy.agyMonitorErrPermission}</p>
            ) : null}
            {agy.errorMessage ? (
              <p role="alert" className="max-w-xs text-xs text-destructive-foreground">
                {agy.errorMessage}
              </p>
            ) : null}
          </div>
        )
      ) : (
        <iframe
          key={`${url.href}:${reloadTick}`}
          ref={bindFrame}
          src={url.href}
          title={config.title}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          onLoad={() => setLoadedUrl(url.href)}
          className="min-h-0 w-full flex-1 bg-background"
        />
      )}
    </div>
  );
}

function AgyMonitorQuickCard() {
  const copy = useDockCopy();
  const agy = useAgyMonitorController(true);
  const portId = useId();
  const pathId = useId();
  const [configOpen, setConfigOpen] = useState(false);
  const [portDraft, setPortDraft] = useState(() => String(agy.port));
  const [pathDraft, setPathDraft] = useState(() => agy.customPath);
  const [portError, setPortError] = useState<string | null>(null);

  const needsPathHelp =
    agy.status?.errorReason === "not_found" || agy.status?.errorReason === "invalid_path";
  const showConfig = configOpen || needsPathHelp;
  const running = agy.status?.status === "running";
  const statusLabel =
    agy.busy === "start"
      ? copy.agyMonitorStarting
      : agy.busy === "stop"
        ? copy.agyMonitorStopping
        : running
          ? copy.agyMonitorRunning.replace("{port}", String(agy.status?.port ?? agy.port))
          : copy.agyMonitorStopped;

  return (
    <div
      data-agy-monitor-quick-card
      className="space-y-2.5 rounded-lg border border-border bg-background p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h3 className="flex items-center gap-1.5 text-sm font-medium">
            <Gauge aria-hidden="true" className="size-3.5 text-primary" />
            {copy.agyMonitorTitle}
          </h3>
          <p className="text-2xs leading-relaxed text-muted-foreground">{copy.agyMonitorDesc}</p>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-2 py-0.5 text-2xs tabular-nums ${
            running ? "text-success-foreground" : "text-muted-foreground"
          }`}
        >
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-full ${running ? "bg-success-foreground" : "bg-muted-foreground/60"}`}
          />
          {statusLabel}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {running ? (
          <>
            <Button size="sm" onClick={() => agy.openPanelTab(agy.status?.port ?? agy.port)}>
              <ExternalLink />
              {copy.agyMonitorOpenPanel}
            </Button>
            {agy.status?.managed && agy.canOperate ? (
              <Button
                size="sm"
                variant="outline"
                disabled={agy.busy !== null}
                onClick={() => void agy.stop()}
              >
                <Square />
                {copy.agyMonitorStop}
              </Button>
            ) : (
              <span className="text-2xs text-muted-foreground">
                {copy.agyMonitorExternalProcess}
              </span>
            )}
          </>
        ) : (
          <Button
            size="sm"
            disabled={!agy.canOperate || agy.busy !== null || agy.environmentId === null}
            onClick={() => void agy.start({ openAfter: true })}
          >
            <Play />
            {agy.busy === "start" ? copy.agyMonitorStarting : copy.agyMonitorQuickStart}
          </Button>
        )}
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={showConfig}
          className="ms-auto"
          onClick={() => setConfigOpen((open) => !open)}
        >
          {copy.agyMonitorSettings}
          <ChevronDown
            aria-hidden="true"
            className={`size-3 transition-transform ${showConfig ? "rotate-180" : ""}`}
          />
        </Button>
      </div>

      {!agy.canOperate && agy.environmentId !== null ? (
        <p className="text-xs text-muted-foreground">{copy.agyMonitorErrPermission}</p>
      ) : null}

      {agy.errorMessage ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {agy.errorMessage}
        </p>
      ) : null}

      {showConfig ? (
        <form
          className="space-y-2 border-t border-border/70 pt-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            const parsedPort = Number(portDraft.trim());
            if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
              setPortError(copy.agyMonitorInvalidPort);
              return;
            }
            setPortError(null);
            dockPreferences.getState().setAgyMonitorConfig({
              port: parsedPort,
              path: pathDraft,
            });
          }}
        >
          <div className="space-y-1">
            <label className="text-2xs font-medium text-muted-foreground" htmlFor={portId}>
              {copy.agyMonitorPortLabel}
            </label>
            <Input
              id={portId}
              nativeInput
              inputMode="numeric"
              value={portDraft}
              aria-invalid={portError !== null}
              onChange={(event) => {
                setPortDraft(event.currentTarget.value);
                setPortError(null);
              }}
            />
            {portError ? (
              <p role="alert" className="text-2xs text-destructive-foreground">
                {portError}
              </p>
            ) : null}
          </div>
          <div className="space-y-1">
            <label className="text-2xs font-medium text-muted-foreground" htmlFor={pathId}>
              {copy.agyMonitorPathLabel}
            </label>
            <Input
              id={pathId}
              nativeInput
              value={pathDraft}
              placeholder={agy.status?.discoveredPath ?? copy.agyMonitorPathAuto}
              onChange={(event) => setPathDraft(event.currentTarget.value)}
            />
          </div>
          <div className="flex justify-end">
            <Button type="submit" size="xs" variant="outline">
              {copy.save}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function ExternalForm({
  panel,
  onDone,
}: {
  readonly panel: ExternalWebPanelConfig | null;
  readonly onDone: () => void;
}) {
  const copy = useDockCopy();
  const nameId = useId();
  const urlId = useId();
  const [name, setName] = useState(panel?.title ?? "");
  const [url, setUrl] = useState(panel?.url ?? "");
  const [share, setShare] = useState(panel?.sendReadonlySnapshot ?? false);
  const [submitted, setSubmitted] = useState(false);
  const invalid = submitted && parseExternalPanelUrl(url) === null;
  return (
    <form
      className="space-y-3 rounded-lg border border-border bg-background p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
        const safe = parseExternalPanelUrl(url);
        if (!safe || name.trim() === "") return;
        const dock = dockPreferences.getState();
        dock.upsertExternalPanel({
          id: panel?.id ?? `external-${randomUUID()}`,
          title: name.trim(),
          url: safe.href,
          sendReadonlySnapshot: share,
        });
        onDone();
      }}
    >
      <div className="space-y-1">
        <label className="text-xs font-medium" htmlFor={nameId}>
          {copy.panelTitle}
        </label>
        <Input
          id={nameId}
          nativeInput
          required
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </div>
      <div className="space-y-1">
        <label className="text-xs font-medium" htmlFor={urlId}>
          {copy.panelUrl}
        </label>
        <Input
          id={urlId}
          nativeInput
          required
          type="url"
          value={url}
          aria-invalid={invalid}
          onChange={(event) => {
            setUrl(event.currentTarget.value);
            setShare(false);
          }}
        />
        {invalid && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {copy.invalidUrl}
          </p>
        )}
      </div>
      <label className="flex items-center gap-2 text-xs font-medium">
        <Checkbox checked={share} onCheckedChange={setShare} />
        {copy.snapshotOptIn}
      </label>
      <p className="text-xs text-muted-foreground">{copy.snapshotHelp}</p>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          {copy.cancel}
        </Button>
        <Button type="submit" size="sm">
          {copy.save}
        </Button>
      </div>
    </form>
  );
}

export function ExternalWebSettings() {
  const copy = useDockCopy();
  const panels = useStore(dockPreferences, (state) => state.externalPanels);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const current = panels.find((panel) => panel.id === editing) ?? null;
  return (
    <section className="space-y-3 p-3">
      <AgyMonitorQuickCard />
      <div className="space-y-2">
        <p className="text-xs leading-relaxed text-muted-foreground">{copy.noExternal}</p>
        <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
          <Plus />
          {copy.addPanel}
        </Button>
      </div>
      {editing && <ExternalForm key={editing} panel={current} onDone={() => setEditing(null)} />}
      {panels.map((panel) => (
        <div key={panel.id} className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex min-w-0 items-start gap-2">
            <Globe className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-medium">{panel.title}</h3>
              <p
                className="truncate font-mono text-2xs text-muted-foreground"
                aria-label={panel.url}
              >
                {panel.url}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between gap-1">
            <Button size="xs" variant="ghost" onClick={() => setEditing(panel.id)}>
              {copy.editPanel}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              aria-label={copy.deletePanel}
              onClick={() => {
                if (editing === panel.id) setEditing(null);
                dockPreferences.getState().removeExternalPanel(panel.id);
              }}
            >
              <Trash2 />
            </Button>
          </div>
        </div>
      ))}
      <p className="text-xs leading-relaxed text-muted-foreground">{copy.frameNotice}</p>
    </section>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "external-web",
  title: en.external,
  icon: "globe",
  order: 20,
  renderPanel: () => <ExternalWebSettings />,
};
