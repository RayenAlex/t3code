import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AgyMonitorErrorReason, AgyMonitorStatus } from "@t3tools/contracts/agyMonitor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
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
import { useId, useState } from "react";
import { useStore } from "zustand";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import en from "../copy/en.json";
import {
  canOpenAgyMonitorLocally,
  externalPanelDocument,
  parseExternalPanelUrl,
} from "../host/externalUrl";
import { dockPreferences, useDockCopy, useDockRuntime } from "../host/panelContext";
import type { CustomDockPanelDefinition, ExternalWebPanelConfig } from "../host/types";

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
  const runtime = useDockRuntime();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = runtime.environmentId ?? primaryEnvironmentId;
  const connection = Option.getOrUndefined(usePreparedConnection(enabled ? environmentId : null));
  const canOpenLocally = canOpenAgyMonitorLocally(connection);
  const configuredPort = useStore(dockPreferences, (state) => state.agyMonitorPort);
  const customPath = useStore(dockPreferences, (state) => state.agyMonitorPath);
  const port = overridePort ?? configuredPort;

  const m = useMessages();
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

  const openPanelTab = useStableCallback(
    (targetPort: number, expectedEnvironmentId = environmentId) => {
      if (
        !enabled ||
        environmentId === null ||
        environmentId !== expectedEnvironmentId ||
        !canOpenAgyMonitorLocally(readPreparedConnection(environmentId))
      )
        return;
      const dock = dockPreferences.getState();
      const existing = dock.externalPanels.find((panel) => panel.id === AGY_MONITOR_PANEL_ID);
      dock.upsertExternalPanel({
        id: AGY_MONITOR_PANEL_ID,
        title: existing?.title ?? copy.agyMonitorTitle,
        url: preferredLoopbackUrl(targetPort),
      });
      dock.setActivePanelId(AGY_MONITOR_PANEL_ID);
      dock.setDrawerOpen(true);
    },
  );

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
      if (options.openAfter) openPanelTab(exit.value.port, environmentId);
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
    canOpenLocally,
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

export function ExternalPanelFrame({ config }: { readonly config: ExternalWebPanelConfig }) {
  const copy = useDockCopy();
  const configuredPort = useStore(dockPreferences, (state) => state.agyMonitorPort);
  const url = parseExternalPanelUrl(config.url);
  const isAgyMonitor = isAgyMonitorTarget(config, url, configuredPort);
  const targetPort = url ? effectiveUrlPort(url) : configuredPort;
  const agy = useAgyMonitorController(isAgyMonitor, targetPort);

  const [reloadTick, setReloadTick] = useState(0);
  const srcDoc = isAgyMonitor
    ? null
    : externalPanelDocument(config.url, config.title, globalThis.location.origin);
  if (!url) return <p className="p-3 text-xs text-destructive-foreground">{copy.invalidUrl}</p>;

  const running = agy.status?.status === "running";
  const canOpenOutside = !isAgyMonitor || agy.canOpenLocally;
  const outsideUrl = isAgyMonitor ? preferredLoopbackUrl(agy.status?.port ?? targetPort) : url.href;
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
          disabled={!canOpenOutside}
          {...(canOpenOutside
            ? { render: <a href={outsideUrl} target="_blank" rel="noreferrer noopener" /> }
            : {})}
        >
          <ExternalLink />
        </Button>
      </div>
      {isAgyMonitor && !agy.canOpenLocally ? (
        <p className="p-3 text-xs text-muted-foreground">{copy.agyMonitorLocalOnly}</p>
      ) : null}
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
            {agy.canOpenLocally ? (
              <p className="max-w-xs text-xs text-muted-foreground">
                {copy.agyMonitorIsolatedNotice.replace("{origin}", new URL(outsideUrl).origin)}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                size="sm"
                disabled={!agy.canOpenLocally}
                {...(agy.canOpenLocally
                  ? { render: <a href={outsideUrl} target="_blank" rel="noreferrer noopener" /> }
                  : {})}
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
      ) : srcDoc !== null ? (
        // oxlint-disable-next-line react/iframe-missing-sandbox -- The trusted wrapper uses CSP to block scripts and limit the nested sandbox to one external origin.
        <iframe
          key={`${url.href}:${reloadTick}`}
          srcDoc={srcDoc}
          title={config.title}
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 bg-background"
        />
      ) : null}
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
            <Button
              size="sm"
              disabled={!agy.canOpenLocally}
              onClick={() => agy.openPanelTab(agy.status?.port ?? agy.port)}
            >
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
            onClick={() => void agy.start({ openAfter: agy.canOpenLocally })}
          >
            <Play />
            {agy.busy === "start"
              ? copy.agyMonitorStarting
              : agy.canOpenLocally
                ? copy.agyMonitorQuickStart
                : copy.agyMonitorStart}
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

      {!agy.canOpenLocally && agy.environmentId !== null ? (
        <p className="text-xs text-muted-foreground">{copy.agyMonitorLocalOnly}</p>
      ) : null}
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
          onChange={(event) => setUrl(event.currentTarget.value)}
        />
        {invalid && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {copy.invalidUrl}
          </p>
        )}
      </div>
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
