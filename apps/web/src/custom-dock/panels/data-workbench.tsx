import { Tabs } from "@base-ui/react/tabs";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  SafeDataConnectionSummary,
  SafeDataConnectionsListResponse,
  SafeDataDatasetSummary,
  SafeDataDatasetsListResponse,
} from "@t3tools/contracts/safeData";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  Check,
  Copy,
  Database,
  FileSpreadsheet,
  IdCard,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { toastManager } from "../../components/ui/toast";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { dispatchSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import { cn } from "../../lib/utils";
import {
  type SafeDataList,
  useSafeDataConnections,
  useSafeDataDatasets,
} from "../../safe-xlsx/inventory";
import { MaskingRecordsPanel } from "../../safe-xlsx/MaskingRecordsPanel";
import { SafeDataConnectionsManager } from "../../safe-xlsx/SafeDataConnectionsManager";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentLabel } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import en from "../copy/en.json";
import {
  createDataWorkbenchTask,
  dataWorkbenchProjectKey,
  dataWorkbenchRowCountDelta,
  type DataWorkbenchTask,
  deleteDataWorkbenchTask,
  type NewDataWorkbenchTaskInput,
  recordDataWorkbenchRun,
  saveDataWorkbenchTask,
  useDataWorkbenchTasks,
} from "../core/dataWorkbenchStore";
import {
  buildDataTaskPrompt,
  type DataTaskPromptMode,
  deriveReleaseScope,
  type ReleaseScope,
  type ReleaseScopeKind,
  mapWslWindowsPath,
} from "../core/environmentPassport";
import { DockTab, DockTabList } from "../host/DockTabs";
import { useDockCopy, useDockRuntime } from "../host/panelContext";
import type { CustomDockPanelDefinition, CustomDockThreadSnapshot } from "../host/types";

const CONNECTIONS_YAML_TEMPLATE = `# connections.local.yaml · chmod 600 · never enters the agent environment
connections:
  zjsf-readonly:
    name: zjsf-readonly
    dialect: mysql # mysql | postgresql | sqlite
    read_dsn: "mysql://READONLY_USER:PASSWORD@HOST:3306/DBNAME"
`;

const RELEASE_SCOPE_LABEL = {
  none: "releaseScopeNone",
  backend_only: "releaseScopeBackendOnly",
  frontend_only: "releaseScopeFrontendOnly",
  full_stack: "releaseScopeFullStack",
  other: "releaseScopeOther",
} as const satisfies Record<ReleaseScopeKind, keyof typeof en>;

const RELEASE_SCOPE_TONE: Readonly<Record<ReleaseScopeKind, string>> = {
  none: "bg-muted text-muted-foreground",
  backend_only: "bg-info-foreground/15 text-info-foreground",
  frontend_only: "bg-info-foreground/15 text-info-foreground",
  full_stack: "bg-warning-foreground/15 text-warning-foreground",
  other: "bg-muted text-muted-foreground",
};

const TASK_SOURCES = ["db", "xlsx"] as const;
const EMPTY_CONNECTIONS: ReadonlyArray<SafeDataConnectionSummary> = [];
const EMPTY_DATASETS: ReadonlyArray<SafeDataDatasetSummary> = [];

function basename(path: string): string {
  return (
    path
      .replaceAll("\\", "/")
      .split("/")
      .filter((segment) => segment !== "")
      .at(-1) ?? path
  );
}

function splitFilterChips(filterSummary: string): ReadonlyArray<string> {
  return [
    ...new Set(
      filterSummary
        .split(/[;；\n]/)
        .map((chip) => chip.trim())
        .filter((chip) => chip !== ""),
    ),
  ];
}

function DataWorkbenchPanel() {
  const { snapshot } = useDockRuntime();
  if (!snapshot) return null;
  return (
    <DataWorkbenchScope
      key={`${snapshot.threadMeta.environmentId}:${snapshot.threadMeta.threadId}`}
      snapshot={snapshot}
    />
  );
}

function DataWorkbenchIdle() {
  const copy = useDockCopy();
  const { environmentId } = useDockRuntime();
  return (
    <p className="p-4 text-sm text-muted-foreground">
      {environmentId === undefined ? copy.dataWorkbenchIdle : copy.loading}
    </p>
  );
}

export interface EnvironmentPassport {
  readonly projectTitle: string | null;
  readonly environmentLabel: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly pathMap: ReturnType<typeof mapWslWindowsPath>;
  readonly runningTerminalCount: number;
}

function DataWorkbenchScope({ snapshot }: { readonly snapshot: CustomDockThreadSnapshot }) {
  const scope = scopeThreadRef(snapshot.threadMeta.environmentId, snapshot.threadMeta.threadId);
  const shell = useQuietThreadShell(scope);
  const project = useProject(shell ? scopeProjectRef(scope.environmentId, shell.projectId) : null);
  const environmentLabel = useEnvironmentLabel(scope.environmentId) ?? scope.environmentId;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: scope.environmentId,
    threadId: scope.threadId,
  });
  const safeDataEnabled = useEnvironmentSettings(
    scope.environmentId,
    (settings) => settings.safeData.enabled,
  );
  const canWriteConnections = useEnvironmentScope(scope.environmentId, AuthSettingsWriteScope);
  const cwd = shell?.worktreePath ?? project?.workspaceRoot ?? null;

  return (
    <DataWorkbenchBody
      scope={scope}
      snapshot={snapshot}
      safeDataEnabled={safeDataEnabled}
      canWriteConnections={canWriteConnections}
      projectKey={cwd === null ? null : dataWorkbenchProjectKey(scope.environmentId, cwd)}
      passport={{
        projectTitle: project?.title ?? null,
        environmentLabel,
        branch: shell?.branch ?? null,
        worktreePath: shell?.worktreePath ?? null,
        pathMap: mapWslWindowsPath(cwd),
        runningTerminalCount: runningTerminalIds.length,
      }}
    />
  );
}

export function DataWorkbenchBody({
  scope,
  snapshot,
  safeDataEnabled,
  canWriteConnections,
  projectKey,
  passport,
}: {
  readonly scope: ScopedThreadRef;
  readonly snapshot: CustomDockThreadSnapshot;
  readonly safeDataEnabled: boolean;
  readonly canWriteConnections: boolean;
  readonly projectKey: string | null;
  readonly passport: EnvironmentPassport;
}) {
  const copy = useDockCopy();
  const connections = useSafeDataConnections(safeDataEnabled, scope.environmentId);
  const datasets = useSafeDataDatasets(safeDataEnabled, scope.environmentId);
  const tasks = useDataWorkbenchTasks(projectKey ?? "");
  const [tab, setTab] = useState<"tasks" | "audit">("tasks");
  const [formSeed, setFormSeed] = useState<TaskFormSeed | null>(null);
  const [connectionsDialogOpen, setConnectionsDialogOpen] = useState(false);

  const availableConnections =
    connections.state._tag === "ready" ? connections.state.value.connections : EMPTY_CONNECTIONS;
  const availableConnectionNames = new Set(
    availableConnections.map((connection) => connection.name),
  );
  const availableDatasets =
    datasets.state._tag === "ready" ? datasets.state.value.datasets : EMPTY_DATASETS;

  const fillPrompt = (task: DataWorkbenchTask, mode: DataTaskPromptMode) => {
    const prompt = buildDataTaskPrompt(task, { mode, copy });
    if (prompt === "") return;
    const current = (readComposerDraftPrompt(scope) ?? "").trim();
    useComposerDraftStore
      .getState()
      .setPrompt(scope, current === "" ? prompt : `${current}\n\n${prompt}`);
    dispatchSnapShotComposerFocus();
    toastManager.add({ type: "success", title: copy.protoFilledToast });
  };

  const isBlocked = (task: DataWorkbenchTask) =>
    task.source === "db" &&
    (task.connection === null || !availableConnectionNames.has(task.connection));

  return (
    <section aria-label={copy.dataWorkbench} className="space-y-3 p-3" data-workbench-panel>
      <PassportCard
        passport={passport}
        releaseScope={deriveReleaseScope(snapshot.activity.changedPaths)}
        safeDataEnabled={safeDataEnabled}
        connections={connections}
        canConfigureConnections={canWriteConnections}
        onConfigureConnections={() => setConnectionsDialogOpen(true)}
      />

      <Tabs.Root
        value={tab}
        onValueChange={(value) => {
          if (value === "tasks" || value === "audit") setTab(value);
        }}
        className="space-y-2.5"
      >
        <DockTabList aria-label={copy.dataWorkbench}>
          <DockTab value="tasks">
            <Database className="size-3.5" aria-hidden="true" />
            {copy.dataTasksTab}
          </DockTab>
          <DockTab value="audit">
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            {copy.maskingAuditTab}
          </DockTab>
        </DockTabList>

        <Tabs.Panel value="tasks" className="space-y-3 outline-none">
          {projectKey !== null && (
            <>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{copy.dataTasksTab}</h3>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setFormSeed({ source: "db", title: "", datasetId: null })}
                >
                  <Plus className="size-3" aria-hidden="true" />
                  {copy.addDataTask}
                </Button>
              </div>
              {formSeed !== null && (
                <TaskForm
                  key={JSON.stringify(formSeed)}
                  seed={formSeed}
                  connections={availableConnections}
                  datasets={availableDatasets}
                  onCancel={() => setFormSeed(null)}
                  onSave={(input) => {
                    saveDataWorkbenchTask(createDataWorkbenchTask(projectKey, input));
                    setFormSeed(null);
                  }}
                />
              )}
              {tasks.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
                  {copy.noDataTasks}
                </p>
              ) : (
                tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    blocked={isBlocked(task)}
                    onFill={fillPrompt}
                    onDelete={deleteDataWorkbenchTask}
                  />
                ))
              )}
              <VaultDatasetList
                list={datasets}
                onCreate={(dataset) =>
                  setFormSeed({
                    source: "xlsx",
                    title: dataset.filename,
                    datasetId: dataset.datasetId,
                  })
                }
              />
            </>
          )}
        </Tabs.Panel>

        <Tabs.Panel value="audit" className="outline-none">
          <MaskingRecordsPanel environmentId={scope.environmentId} />
        </Tabs.Panel>
      </Tabs.Root>

      <Dialog open={connectionsDialogOpen} onOpenChange={(open) => setConnectionsDialogOpen(open)}>
        <DialogPopup className="max-w-2xl" aria-label={copy.safeDataConfigureConnections}>
          <DialogHeader>
            <DialogTitle>{copy.safeDataConfigureConnections}</DialogTitle>
            <DialogDescription>{copy.safeDataConnectionsDialogDescription}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <SafeDataConnectionsManager
              environmentId={scope.environmentId}
              connections={availableConnections}
              loading={
                connections.state._tag === "loading" ||
                (connections.state._tag === "ready" && connections.state.refreshing)
              }
              error={connections.state._tag === "failed" ? connections.state.message : null}
              readOnly={!canWriteConnections}
              onConnectionsMutated={connections.refresh}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </section>
  );
}

function PassportCard({
  passport: { projectTitle, environmentLabel, branch, worktreePath, pathMap, runningTerminalCount },
  releaseScope,
  safeDataEnabled,
  connections,
  canConfigureConnections,
  onConfigureConnections,
}: {
  readonly passport: EnvironmentPassport;
  readonly releaseScope: ReleaseScope;
  readonly safeDataEnabled: boolean;
  readonly connections: SafeDataList<SafeDataConnectionsListResponse>;
  readonly canConfigureConnections: boolean;
  readonly onConfigureConnections: () => void;
}) {
  const copy = useDockCopy();
  const [copied, setCopied] = useState<"wsl" | "windows" | null>(null);
  const releaseScopeCounts = copy.releaseScopeCounts
    .replace("{backend}", String(releaseScope.backendCount))
    .replace("{frontend}", String(releaseScope.frontendCount))
    .replace("{other}", String(releaseScope.otherCount));

  const copyPath = (side: "wsl" | "windows") => {
    if (pathMap === null) return;
    const text = side === "wsl" ? pathMap.wslPath : pathMap.windowsPath;
    void navigator.clipboard.writeText(text).then(
      () => setCopied(side),
      () => undefined,
    );
  };

  return (
    <div
      data-passport-card
      className="space-y-2.5 rounded-lg border border-border bg-background p-3"
    >
      <h3 className="flex items-center gap-1.5 text-sm font-medium">
        <IdCard className="size-3.5 text-primary" aria-hidden="true" />
        {copy.passportTitle}
      </h3>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">{copy.passportProject}</dt>
        <dd className="min-w-0 break-words text-foreground">
          {projectTitle ?? copy.missingMetric}
        </dd>
        <dt className="text-muted-foreground">{copy.passportEnvironment}</dt>
        <dd className="min-w-0 break-words text-foreground">{environmentLabel}</dd>
        <dt className="text-muted-foreground">{copy.passportBranch}</dt>
        <dd className="min-w-0 break-all font-mono text-foreground">
          {branch ?? copy.passportNoBranch}
        </dd>
        <dt className="text-muted-foreground">{copy.passportWorkspace}</dt>
        <dd className="min-w-0 break-all text-foreground">
          {worktreePath === null
            ? copy.passportWorkspaceCheckout
            : `${copy.passportWorkspaceWorktree} · ${basename(worktreePath)}`}
        </dd>
        <dt className="text-muted-foreground">{copy.passportReleaseScope}</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            data-release-scope={releaseScope.kind}
            className={cn(
              "rounded-full px-2 py-0.5 text-2xs font-medium",
              RELEASE_SCOPE_TONE[releaseScope.kind],
            )}
          >
            {copy[RELEASE_SCOPE_LABEL[releaseScope.kind]]}
          </span>
          {releaseScope.kind !== "none" && (
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {releaseScopeCounts}
            </span>
          )}
        </dd>
        <dt className="text-muted-foreground">{copy.passportTerminals}</dt>
        <dd className="tabular-nums text-foreground">
          {copy.passportRunningTerminals.replace("{count}", String(runningTerminalCount))}
        </dd>
      </dl>

      {pathMap !== null && (
        <div className="space-y-1.5 border-t border-border/70 pt-2.5">
          <p className="text-2xs font-medium text-muted-foreground">{copy.pathMapTitle}</p>
          <PathRow
            label="WSL"
            value={pathMap.wslPath}
            copied={copied === "wsl"}
            ariaLabel={copy.copyWslPath}
            onCopy={() => copyPath("wsl")}
          />
          <PathRow
            label="Windows"
            value={pathMap.windowsPath}
            copied={copied === "windows"}
            ariaLabel={copy.copyWindowsPath}
            onCopy={() => copyPath("windows")}
          />
        </div>
      )}

      <SafeDataStatus
        enabled={safeDataEnabled}
        list={connections}
        canConfigureConnections={canConfigureConnections}
        onConfigureConnections={onConfigureConnections}
      />
    </div>
  );
}

function PathRow({
  label,
  value,
  copied,
  ariaLabel,
  onCopy,
}: {
  readonly label: string;
  readonly value: string;
  readonly copied: boolean;
  readonly ariaLabel: string;
  readonly onCopy: () => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-14 shrink-0 font-mono text-2xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 break-all font-mono text-2xs text-foreground">{value}</code>
      <Button size="icon-xs" variant="ghost" aria-label={ariaLabel} onClick={onCopy}>
        {copied ? (
          <Check className="size-3 text-success-foreground" aria-hidden="true" />
        ) : (
          <Copy className="size-3" aria-hidden="true" />
        )}
      </Button>
    </div>
  );
}

function SafeDataStatus({
  enabled,
  list,
  canConfigureConnections,
  onConfigureConnections,
}: {
  readonly enabled: boolean;
  readonly list: SafeDataList<SafeDataConnectionsListResponse>;
  readonly canConfigureConnections: boolean;
  readonly onConfigureConnections: () => void;
}) {
  const copy = useDockCopy();
  if (!enabled) {
    return (
      <p
        data-safe-data-state="disabled"
        className="rounded-md bg-muted px-2.5 py-2 text-xs leading-relaxed text-muted-foreground"
      >
        {copy.safeDataDisabled}
      </p>
    );
  }
  const { state, refresh } = list;
  if (state._tag === "idle" || state._tag === "loading") {
    return (
      <p data-safe-data-state="loading" className="text-xs text-muted-foreground">
        {copy.safeDataLoading}
      </p>
    );
  }
  if (state._tag === "failed") {
    return (
      <div
        data-safe-data-state="failed"
        className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
      >
        <p className="text-destructive-foreground">
          {copy.safeDataReadFailed.replace("{message}", state.message)}
        </p>
        <Button size="xs" variant="outline" onClick={refresh}>
          <RefreshCw className="size-3" aria-hidden="true" />
          {copy.refreshConnections}
        </Button>
      </div>
    );
  }
  const { connections } = state.value;
  if (connections.length === 0) {
    return (
      <div
        role="alert"
        data-safe-data-state="blocked"
        className="space-y-2 rounded-lg border border-warning/30 bg-warning/16 p-2.5 text-xs"
      >
        <p className="flex items-center gap-1.5 font-semibold text-warning-foreground">
          <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
          {copy.safeDataNoConnectionsTitle}
        </p>
        <p className="leading-relaxed text-warning-foreground">{copy.safeDataNoConnectionsBody}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={!canConfigureConnections}
            onClick={onConfigureConnections}
            data-safe-data-configure
          >
            <Plus className="size-3" aria-hidden="true" />
            {copy.safeDataConfigureConnections}
          </Button>
          {!canConfigureConnections && (
            <span className="text-2xs text-warning-foreground">
              {copy.safeDataConfigureConnectionsDenied}
            </span>
          )}
        </div>
        <details data-safe-data-yaml>
          <summary className="cursor-pointer text-2xs font-medium text-warning-foreground">
            {copy.safeDataYamlToggle}
          </summary>
          <pre className="mt-1.5 overflow-x-auto rounded-md bg-muted p-2 font-mono text-2xs leading-relaxed whitespace-pre text-foreground">
            {CONNECTIONS_YAML_TEMPLATE}
          </pre>
          <p className="mt-1.5 text-2xs text-muted-foreground">{copy.safeDataYamlNotice}</p>
        </details>
        <Button size="xs" variant="outline" disabled={state.refreshing} onClick={refresh}>
          <RefreshCw className="size-3" aria-hidden="true" />
          {copy.refreshConnections}
        </Button>
      </div>
    );
  }
  return (
    <div data-safe-data-state="ready" className="space-y-1.5">
      <p className="flex items-center gap-1.5 text-xs font-medium text-success-foreground">
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        {copy.safeDataConnectionsReady.replace("{count}", String(connections.length))}
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {connections.map((connection) => (
          <li
            key={connection.name}
            data-safe-connection={connection.name}
            className="rounded-full border border-success-foreground/30 bg-success/12 px-2 py-0.5 font-mono text-2xs text-success-foreground"
          >
            {connection.name} · {connection.dialect}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="xs"
          variant="outline"
          disabled={!canConfigureConnections}
          onClick={onConfigureConnections}
          data-safe-data-configure
        >
          {copy.safeDataConfigureConnections}
        </Button>
        {!canConfigureConnections && (
          <span className="text-2xs text-muted-foreground">
            {copy.safeDataConfigureConnectionsDenied}
          </span>
        )}
      </div>
    </div>
  );
}

interface TaskFormSeed {
  readonly source: (typeof TASK_SOURCES)[number];
  readonly title: string;
  readonly datasetId: string | null;
}

function TaskForm({
  seed,
  connections,
  datasets,
  onCancel,
  onSave,
}: {
  readonly seed: TaskFormSeed;
  readonly connections: ReadonlyArray<SafeDataConnectionSummary>;
  readonly datasets: ReadonlyArray<SafeDataDatasetSummary>;
  readonly onCancel: () => void;
  readonly onSave: (input: NewDataWorkbenchTaskInput) => void;
}) {
  const copy = useDockCopy();
  const titleId = useId();
  const filterId = useId();
  const maskingNoteId = useId();
  const [source, setSource] = useState(seed.source);
  const [title, setTitle] = useState(seed.title);
  const [connection, setConnection] = useState(connections[0]?.name ?? "");
  const [datasetId, setDatasetId] = useState(seed.datasetId ?? datasets[0]?.datasetId ?? "");
  const [filterSummary, setFilterSummary] = useState("");
  const [maskingNote, setMaskingNote] = useState("");
  const trimmedTitle = title.trim();
  const canSave = trimmedTitle !== "" && (source === "db" ? connection !== "" : datasetId !== "");

  return (
    <form
      data-data-task-form
      className="space-y-2.5 rounded-lg border border-border bg-background p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        const shared = {
          title: trimmedTitle,
          filterSummary: filterSummary.trim(),
          maskingNote: maskingNote.trim(),
        };
        onSave(
          source === "db"
            ? { source: "db", connection, ...shared }
            : { source: "xlsx", datasetId, ...shared },
        );
      }}
    >
      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground" htmlFor={titleId}>
          {copy.taskTitleLabel}
        </label>
        <Input
          id={titleId}
          nativeInput
          value={title}
          maxLength={80}
          onChange={(event) => setTitle(event.currentTarget.value)}
        />
      </div>

      <div className="space-y-1">
        <span className="text-2xs font-medium text-muted-foreground">{copy.taskSourceLabel}</span>
        <div
          role="group"
          aria-label={copy.taskSourceLabel}
          className="inline-flex rounded-lg border border-border bg-muted p-0.5"
        >
          {TASK_SOURCES.map((option) => (
            <button
              key={option}
              type="button"
              data-task-source={option}
              aria-pressed={source === option}
              className={cn(
                "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                source === option
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setSource(option)}
            >
              {option === "db" ? copy.taskSourceDb : copy.taskSourceXlsx}
            </button>
          ))}
        </div>
      </div>

      {source === "db" ? (
        connections.length === 0 ? (
          <p className="text-xs text-warning-foreground">{copy.taskNoConnections}</p>
        ) : (
          <Select
            value={connection}
            onValueChange={(value) => {
              if (typeof value === "string") setConnection(value);
            }}
          >
            <SelectTrigger size="sm" aria-label={copy.taskConnectionLabel} data-task-binding="db">
              <SelectValue>{connection}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {connections.map((item) => (
                <SelectItem key={item.name} value={item.name}>
                  {item.name} · {item.dialect}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )
      ) : datasets.length === 0 ? (
        <p className="text-xs text-muted-foreground">{copy.taskNoDatasets}</p>
      ) : (
        <Select
          value={datasetId}
          onValueChange={(value) => {
            if (typeof value === "string") setDatasetId(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={copy.taskDatasetLabel} data-task-binding="xlsx">
            <SelectValue>
              {datasets.find((item) => item.datasetId === datasetId)?.filename ?? datasetId}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {datasets.map((item) => (
              <SelectItem key={item.datasetId} value={item.datasetId}>
                {item.filename}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}

      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground" htmlFor={filterId}>
          {copy.taskFilterLabel}
        </label>
        <Input
          id={filterId}
          nativeInput
          value={filterSummary}
          placeholder={copy.taskFilterPlaceholder}
          onChange={(event) => setFilterSummary(event.currentTarget.value)}
        />
      </div>

      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground" htmlFor={maskingNoteId}>
          {copy.taskMaskingNoteLabel}
        </label>
        <Input
          id={maskingNoteId}
          nativeInput
          value={maskingNote}
          placeholder={copy.taskMaskingNotePlaceholder}
          onChange={(event) => setMaskingNote(event.currentTarget.value)}
        />
      </div>

      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {copy.cancel}
        </Button>
        <Button type="submit" size="sm" disabled={!canSave}>
          {copy.save}
        </Button>
      </div>
    </form>
  );
}

function TaskCard({
  task,
  blocked,
  onFill,
  onDelete,
}: {
  readonly task: DataWorkbenchTask;
  readonly blocked: boolean;
  readonly onFill: (task: DataWorkbenchTask, mode: DataTaskPromptMode) => void;
  readonly onDelete: (taskId: string) => void;
}) {
  const copy = useDockCopy();
  const [recording, setRecording] = useState(false);
  const [rowCountDraft, setRowCountDraft] = useState("");
  const delta = dataWorkbenchRowCountDelta(task);
  const chips = splitFilterChips(task.filterSummary);
  let rowCountText = copy.taskRowsNever;
  if (task.lastRowCount !== null) {
    rowCountText = copy.taskRows.replace("{count}", String(task.lastRowCount));
    if (delta !== null) {
      rowCountText = copy.taskRowsWithDelta
        .replace("{count}", String(task.lastRowCount))
        .replace("{delta}", `${delta >= 0 ? "+" : ""}${delta}`);
    }
  }

  return (
    <article
      data-data-task={task.id}
      className="space-y-2 rounded-lg border border-border bg-background p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <h4 className="min-w-0 break-words text-xs font-semibold text-foreground">{task.title}</h4>
        <span
          data-task-source-badge={task.source}
          className={cn(
            "shrink-0 rounded px-1.5 py-0.5 font-mono text-2xs font-semibold",
            task.source === "db"
              ? "bg-info/12 text-info-foreground"
              : "bg-success/12 text-success-foreground",
          )}
        >
          {task.source === "db"
            ? `${copy.taskSourceDb} · ${task.connection ?? ""}`
            : `${copy.taskSourceXlsx} · ${task.datasetId ?? ""}`}
        </span>
      </div>
      {chips.length > 0 && (
        <ul aria-label={copy.taskFilterLabel} className="flex flex-wrap gap-1">
          {chips.map((chip) => (
            <li
              key={chip}
              className="rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground"
            >
              {chip}
            </li>
          ))}
        </ul>
      )}
      {task.maskingNote !== "" && (
        <p className="flex items-start gap-1 text-2xs text-warning-foreground">
          <ShieldAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          {task.maskingNote}
        </p>
      )}
      <p data-task-row-count className="font-mono text-2xs tabular-nums text-muted-foreground">
        {rowCountText}
      </p>

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="xs"
          variant="outline"
          disabled={blocked}
          onClick={() => onFill(task, "query")}
        >
          {copy.fillQueryPrompt}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={blocked}
          onClick={() => onFill(task, "export")}
        >
          {copy.fillExportPrompt}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={recording}
          onClick={() => setRecording((value) => !value)}
        >
          {copy.recordRows}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          className="ms-auto"
          aria-label={copy.deleteDataTask}
          onClick={() => onDelete(task.id)}
        >
          <Trash2 aria-hidden="true" />
        </Button>
      </div>
      {blocked && <p className="text-2xs text-warning-foreground">{copy.taskDbBlocked}</p>}
      {recording && (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const rowCount = Number.parseInt(rowCountDraft, 10);
            if (!Number.isInteger(rowCount) || rowCount < 0) return;
            recordDataWorkbenchRun(task.id, { rowCount });
            setRecording(false);
          }}
        >
          <label className="min-w-0 flex-1 space-y-1 text-2xs font-medium text-muted-foreground">
            {copy.recordRowsLabel}
            <Input
              nativeInput
              inputMode="numeric"
              value={rowCountDraft}
              onChange={(event) => setRowCountDraft(event.currentTarget.value)}
            />
          </label>
          <Button type="submit" size="sm" variant="outline" disabled={rowCountDraft.trim() === ""}>
            {copy.save}
          </Button>
        </form>
      )}
    </article>
  );
}

function VaultDatasetList({
  list,
  onCreate,
}: {
  readonly list: SafeDataList<SafeDataDatasetsListResponse>;
  readonly onCreate: (dataset: SafeDataDatasetSummary) => void;
}) {
  const copy = useDockCopy();
  const { state } = list;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{copy.vaultDatasetsTitle}</h3>
      {state._tag === "failed" ? (
        <p className="text-xs text-destructive-foreground">
          {copy.safeDataReadFailed.replace("{message}", state.message)}
        </p>
      ) : state._tag === "loading" ? (
        <p className="text-xs text-muted-foreground">{copy.safeDataLoading}</p>
      ) : state._tag === "ready" && state.value.datasets.length === 0 ? (
        <p className="text-xs text-muted-foreground">{copy.vaultNoDatasets}</p>
      ) : state._tag === "ready" ? (
        <ul className="space-y-1.5">
          {state.value.datasets.map((dataset) => (
            <li
              key={dataset.datasetId}
              data-vault-dataset={dataset.datasetId}
              className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5"
            >
              <FileSpreadsheet
                className="size-3.5 shrink-0 text-success-foreground"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-foreground">{dataset.filename}</p>
                <p className="font-mono text-2xs text-muted-foreground">
                  {dataset.tier} ·{" "}
                  {copy.vaultDatasetRows.replace("{count}", String(dataset.totalRows))}
                </p>
              </div>
              <Button size="xs" variant="ghost" onClick={() => onCreate(dataset)}>
                {copy.createTaskFromDataset}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "data-workbench",
  title: en.dataWorkbench,
  icon: "database",
  order: 25,
  renderPanel: () => <DataWorkbenchPanel />,
  renderIdlePanel: () => <DataWorkbenchIdle />,
};
