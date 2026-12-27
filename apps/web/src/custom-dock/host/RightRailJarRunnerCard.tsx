import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  EyeOff,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import {
  buildMvnOpCommand,
  buildNpmShellCommand,
  EMPTY_MODULE_CONFIG,
  formatProxyTargetBadge,
  hasCustomModuleConfig,
  isJarModule,
  isNpmRunnerCommand,
  NPM_DEV_SCRIPT,
  npmRunnerCommand,
  npmRunnerScript,
  resolveProxyTarget,
  validateJarRunnerModuleConfig,
  type JarRunnerCommand,
  type JarRunnerModule,
  type NpmRunnerProject,
  type RunnerCommand,
  type RunnerModule,
  type RunnerModuleConfig,
} from "./jarRunnerModules";
import { useDockCopy } from "./panelContext";

export type {
  JarRunnerCommand,
  JarRunnerModule,
  NpmRunnerProject,
  RunnerCommand,
  RunnerModule,
  RunnerModuleConfig,
} from "./jarRunnerModules";

export interface RunnerModuleRun {
  readonly command: RunnerCommand;
  readonly terminalId: string;
  readonly running: boolean;
}

export interface RunnerModuleView {
  readonly module: RunnerModule;
  readonly run: RunnerModuleRun | null;
  readonly config: RunnerModuleConfig;
  readonly availableProfiles: ReadonlyArray<string>;
}

function formatRunBadge(run: RunnerModuleRun, copy: ReturnType<typeof useDockCopy>): string {
  if (isNpmRunnerCommand(run.command)) return npmRunnerScript(run.command);
  if (run.command === "jar") return copy.jarActionNativeStart;
  if (run.command === "mvn-op") return copy.jarActionStart;
  return copy.jarActionPackage;
}

function StatusDot({ running = true }: { readonly running?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`size-1.5 shrink-0 rounded-full ${running ? "bg-success" : "bg-muted-foreground/45"}`}
    />
  );
}

function jarConfigSummary(config: RunnerModuleConfig, copy: ReturnType<typeof useDockCopy>) {
  const profile = config.profile.trim();
  const port = config.serverPort.trim();
  const debug = config.debugPort.trim();
  const app = `${profile}${port ? `:${port}` : ""}`;
  const debugLabel =
    debug === "0"
      ? copy.jarDebugPortAutomatic
      : debug
        ? copy.jarDebugPortShort.replace("{port}", debug)
        : "";
  return { short: app || debugLabel, full: [app, debugLabel].filter(Boolean).join(" · ") };
}

function JarModuleConfigEditor({
  module,
  config,
  availableProfiles,
  onChangeConfig,
}: {
  readonly module: JarRunnerModule;
  readonly config: RunnerModuleConfig;
  readonly availableProfiles: ReadonlyArray<string>;
  readonly onChangeConfig: (moduleId: string, next: RunnerModuleConfig) => void;
}) {
  const copy = useDockCopy();
  const validation = validateJarRunnerModuleConfig(config);
  const previewCommand = buildMvnOpCommand(module, config);
  const hasCustom = hasCustomModuleConfig(config);
  const activeProfile = config.profile.trim();

  return (
    <div data-jar-config-editor={module.name} className="space-y-2 rounded-lg bg-muted/45 p-2.5">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-1">
          <label
            htmlFor={`jar-profile-${module.id || "root"}`}
            className="text-2xs font-medium text-muted-foreground"
          >
            {copy.jarProfileLabel}
          </label>
          {hasCustom && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-micro"
                    aria-label={copy.jarResetConfig}
                    onClick={() => onChangeConfig(module.id, EMPTY_MODULE_CONFIG)}
                  />
                }
              >
                <RotateCcw aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup side="top">{copy.jarResetConfig}</TooltipPopup>
            </Tooltip>
          )}
        </div>
        <Input
          id={`jar-profile-${module.id || "root"}`}
          size="compact"
          font="mono"
          aria-invalid={!validation.profileValid || undefined}
          placeholder={copy.jarProfilePlaceholder}
          value={config.profile}
          onChange={(event) =>
            onChangeConfig(module.id, {
              ...config,
              profile: event.currentTarget.value,
            })
          }
        />
        {availableProfiles.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {availableProfiles.map((profile) => {
              const selected = activeProfile === profile;
              return (
                <button
                  key={profile}
                  type="button"
                  onClick={() =>
                    onChangeConfig(module.id, {
                      ...config,
                      profile: selected ? "" : profile,
                    })
                  }
                  className={
                    selected
                      ? "cursor-pointer rounded-md bg-foreground px-1.5 py-0.5 font-mono text-2xs font-medium text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      : "cursor-pointer rounded-md bg-background/75 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  }
                >
                  {profile}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <div className="space-y-1">
          <label
            htmlFor={`jar-server-port-${module.id || "root"}`}
            className="block text-2xs font-medium text-muted-foreground"
          >
            {copy.jarServerPortLabel}
          </label>
          <Input
            id={`jar-server-port-${module.id || "root"}`}
            size="compact"
            font="mono"
            inputMode="numeric"
            aria-invalid={!validation.serverPortValid || undefined}
            placeholder={copy.jarServerPortPlaceholder}
            value={config.serverPort}
            onChange={(event) =>
              onChangeConfig(module.id, {
                ...config,
                serverPort: event.currentTarget.value,
              })
            }
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor={`jar-debug-port-${module.id || "root"}`}
            className="block text-2xs font-medium text-muted-foreground"
          >
            {copy.jarDebugPortLabel}
          </label>
          <Input
            id={`jar-debug-port-${module.id || "root"}`}
            size="compact"
            font="mono"
            inputMode="numeric"
            aria-invalid={!validation.debugPortValid || undefined}
            placeholder={String(module.debugPort ?? 50055)}
            value={config.debugPort}
            onChange={(event) =>
              onChangeConfig(module.id, {
                ...config,
                debugPort: event.currentTarget.value,
              })
            }
          />
        </div>
      </div>

      {!validation.isValid && (
        <p role="status" className="text-2xs leading-snug text-destructive-foreground">
          {copy.jarInvalidConfig}
        </p>
      )}

      <p className="rounded-md bg-background/65 px-2 py-1 font-mono text-2xs break-all text-muted-foreground">
        {previewCommand}
      </p>
    </div>
  );
}

interface BackendPortSuggestion {
  readonly label: string;
  readonly port: string;
}

function NpmProjectConfigEditor({
  project,
  config,
  backendPortSuggestions,
  onChangeConfig,
}: {
  readonly project: NpmRunnerProject;
  readonly config: RunnerModuleConfig;
  readonly backendPortSuggestions: ReadonlyArray<BackendPortSuggestion>;
  readonly onChangeConfig: (moduleId: string, next: RunnerModuleConfig) => void;
}) {
  const copy = useDockCopy();
  const resolvedProxy = resolveProxyTarget(config.proxyTarget);
  const proxyTargetValid = resolvedProxy !== null;
  const inputId = `npm-proxy-${project.id}`;

  return (
    <div data-jar-config-editor={project.name} className="space-y-2 rounded-lg bg-muted/45 p-2.5">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-1">
          <label htmlFor={inputId} className="text-2xs font-medium text-muted-foreground">
            {copy.npmProxyTargetLabel}
          </label>
          {config.proxyTarget.length > 0 && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-micro"
                    aria-label={copy.jarResetConfig}
                    onClick={() => onChangeConfig(project.id, EMPTY_MODULE_CONFIG)}
                  />
                }
              >
                <RotateCcw aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup side="top">{copy.jarResetConfig}</TooltipPopup>
            </Tooltip>
          )}
        </div>
        <Input
          id={inputId}
          size="compact"
          font="mono"
          aria-invalid={!proxyTargetValid || undefined}
          placeholder={copy.npmProxyTargetPlaceholder}
          value={config.proxyTarget}
          onChange={(event) =>
            onChangeConfig(project.id, {
              ...config,
              proxyTarget: event.currentTarget.value,
            })
          }
        />
        {backendPortSuggestions.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {backendPortSuggestions.map((suggestion) => {
              const targetUrl = `http://localhost:${suggestion.port}`;
              const selected = resolvedProxy === targetUrl;
              return (
                <button
                  key={`${suggestion.label}:${suggestion.port}`}
                  type="button"
                  onClick={() =>
                    onChangeConfig(project.id, {
                      ...config,
                      proxyTarget: selected ? "" : suggestion.port,
                    })
                  }
                  className={
                    selected
                      ? "cursor-pointer rounded-md bg-foreground px-1.5 py-0.5 font-mono text-2xs font-medium text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      : "cursor-pointer rounded-md bg-background/75 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  }
                >
                  {`${suggestion.label} :${suggestion.port}`}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {!proxyTargetValid && (
        <p role="status" className="text-2xs leading-snug text-destructive-foreground">
          {copy.npmInvalidProxyTarget}
        </p>
      )}

      <p className="rounded-md bg-background/65 px-2 py-1 font-mono text-2xs break-all text-muted-foreground">
        {buildNpmShellCommand(NPM_DEV_SCRIPT, config)}
      </p>
    </div>
  );
}

function ModuleConfigEditor({
  view,
  backendPortSuggestions,
  onChangeConfig,
}: {
  readonly view: RunnerModuleView;
  readonly backendPortSuggestions: ReadonlyArray<BackendPortSuggestion>;
  readonly onChangeConfig: (moduleId: string, next: RunnerModuleConfig) => void;
}) {
  const { module, config } = view;
  return module.kind === "jar" ? (
    <JarModuleConfigEditor
      module={module}
      config={config}
      availableProfiles={view.availableProfiles}
      onChangeConfig={onChangeConfig}
    />
  ) : (
    <NpmProjectConfigEditor
      project={module}
      config={config}
      backendPortSuggestions={backendPortSuggestions}
      onChangeConfig={onChangeConfig}
    />
  );
}

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

type RunnerDrawer = "config" | "actions";

interface RunnerActions {
  readonly onRun: (module: JarRunnerModule, command: JarRunnerCommand) => void;
  readonly onRunNpm: (project: NpmRunnerProject, script: string) => void;
  readonly onOpenTerminal: (terminalId: string) => void;
  readonly onStop: (moduleId: string, terminalId: string) => void;
  readonly onChangeConfig: (moduleId: string, next: RunnerModuleConfig) => void;
  readonly onHide: () => void;
}

interface RunnerAction {
  readonly command: RunnerCommand;
  readonly label: string;
  readonly accessibleLabel: string;
  readonly tooltip: string;
  readonly disabled: boolean;
  readonly run: () => void;
}

function moduleActions(
  { module, config }: RunnerModuleView,
  named: boolean,
  disabled: boolean,
  copy: ReturnType<typeof useDockCopy>,
  { onRun, onRunNpm }: RunnerActions,
): { readonly primary: RunnerAction | undefined; readonly secondary: readonly RunnerAction[] } {
  if (isJarModule(module)) {
    const configInvalid = !validateJarRunnerModuleConfig(config).isValid;
    const action = (command: JarRunnerCommand, label: string, tooltip: string): RunnerAction => ({
      command,
      label,
      accessibleLabel: named
        ? copy.jarRunModuleAction.replace("{module}", module.name).replace("{action}", label)
        : label,
      tooltip,
      disabled: disabled || (command !== "mvn-p" && configInvalid),
      run: () => onRun(module, command),
    });
    return {
      primary: action(
        "mvn-op",
        copy.jarActionStart,
        copy.jarRunMvnOpTooltip.replace("{command}", buildMvnOpCommand(module, config)),
      ),
      secondary: [
        action("jar", copy.jarActionNativeStart, copy.jarRunJarTooltip),
        action("mvn-p", copy.jarActionPackage, copy.jarRunMvnPTooltip),
      ],
    };
  }

  const proxyValid = resolveProxyTarget(config.proxyTarget) !== null;
  const action = (script: string): RunnerAction => ({
    command: npmRunnerCommand(script),
    label: script.startsWith("build:") ? script.slice("build:".length) : script,
    accessibleLabel: named
      ? copy.npmRunModuleScript.replace("{module}", module.name).replace("{script}", script)
      : script,
    tooltip: copy.npmRunScriptTooltip.replace("{command}", buildNpmShellCommand(script, config)),
    disabled: disabled || (script === NPM_DEV_SCRIPT && !proxyValid),
    run: () => onRunNpm(module, script),
  });
  return {
    primary: module.scripts.includes(NPM_DEV_SCRIPT) ? action(NPM_DEV_SCRIPT) : undefined,
    secondary: module.scripts.filter((script) => script !== NPM_DEV_SCRIPT).map(action),
  };
}

function RunnerIconButton({
  label,
  tooltip = label,
  disabled,
  destructive,
  onClick,
  children,
}: {
  readonly label: string;
  readonly tooltip?: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant={destructive ? "ghost-destructive" : "ghost-muted"}
            size="icon-xs"
            disabled={disabled}
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function RunnerHideButton({ onClick }: { readonly onClick: () => void }) {
  const copy = useDockCopy();
  return (
    <RunnerIconButton label={copy.runnerHide} tooltip={copy.runnerHideTooltip} onClick={onClick}>
      <EyeOff aria-hidden="true" />
    </RunnerIconButton>
  );
}

function RunnerActionButton({
  action,
  label,
  primary,
  mono,
  running,
}: {
  readonly action: RunnerAction;
  readonly label?: string;
  readonly primary?: boolean;
  readonly mono: boolean;
  readonly running: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            disabled={action.disabled}
            aria-label={action.accessibleLabel}
            onClick={action.run}
            className={`inline-flex min-w-0 cursor-pointer items-center gap-1.5 font-medium transition-colors disabled:cursor-default disabled:opacity-45 ${FOCUS_RING} ${
              primary
                ? "h-full flex-1 px-2 text-left text-xs hover:bg-foreground/7"
                : "h-7 max-w-full justify-center rounded-md border border-border/60 bg-background/65 px-2 text-2xs hover:bg-accent"
            }`}
          />
        }
      >
        {running && <StatusDot />}
        {!running && primary && (
          <Play
            className="size-2.5 shrink-0 fill-current text-muted-foreground"
            aria-hidden="true"
          />
        )}
        {!running && action.command === "jar" && (
          <Zap className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span className={mono ? "truncate font-mono" : "truncate"}>{label ?? action.label}</span>
      </TooltipTrigger>
      <TooltipPopup side="top">{action.tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function RunnerModuleRow({
  view,
  canRun,
  disabled,
  named,
  drawer,
  backendPortSuggestions,
  actions,
  onToggleDrawer,
}: {
  readonly view: RunnerModuleView;
  readonly canRun: boolean;
  readonly disabled: boolean;
  readonly named: boolean;
  readonly drawer: RunnerDrawer | null;
  readonly backendPortSuggestions: ReadonlyArray<BackendPortSuggestion>;
  readonly actions: RunnerActions;
  readonly onToggleDrawer: (drawer: RunnerDrawer) => void;
}) {
  const copy = useDockCopy();
  const drawerId = useId();
  const { module, run, config } = view;
  const isJar = isJarModule(module);
  const { primary, secondary } = moduleActions(view, named, disabled, copy, actions);
  const withModule = (label: string) => label.replace("{module}", module.name);
  const configureLabel = isJar
    ? named
      ? withModule(copy.jarConfigureModule)
      : copy.jarConfigure
    : named
      ? withModule(copy.npmConfigureModule)
      : copy.npmConfigure;
  const moreLabel = isJar
    ? named
      ? withModule(copy.runnerMoreModuleActions)
      : copy.runnerMoreActions
    : named
      ? withModule(copy.runnerModuleBuildScripts)
      : copy.runnerBuildScripts;
  const terminalLabel = named ? withModule(copy.jarOpenModuleTerminal) : copy.jarOpenTerminal;
  const stopLabel = named ? withModule(copy.jarStopModuleRun) : copy.jarStopRun;
  const jarSummary = isJar ? jarConfigSummary(config, copy) : null;
  const proxyBadge = isJar ? null : formatProxyTargetBadge(config.proxyTarget);
  const configBadge = jarSummary?.short || proxyBadge;
  const configTooltip = jarSummary?.full || proxyBadge;
  const editing = drawer === "config";
  const showingActions = drawer === "actions";
  const MoreChevron = showingActions ? ChevronUp : ChevronDown;
  const moreButton = secondary.length > 0 && (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={moreLabel}
            aria-expanded={showingActions}
            aria-controls={showingActions ? drawerId : undefined}
            onClick={() => onToggleDrawer("actions")}
            className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground ${FOCUS_RING} ${
              primary ? "shrink-0" : "min-w-0 flex-1 justify-between bg-muted/70 px-2"
            }`}
          />
        }
      >
        {!primary || (!named && !run?.running) ? (
          <span className="truncate">
            {!primary && named ? module.name : isJar ? copy.runnerMore : copy.runnerBuild}
          </span>
        ) : null}
        {!isJar && (
          <span aria-hidden="true" className="rounded-full bg-muted px-1 font-mono tabular-nums">
            {secondary.length}
          </span>
        )}
        <MoreChevron className="size-3 shrink-0" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipPopup side="top">{moreLabel}</TooltipPopup>
    </Tooltip>
  );

  return (
    <div data-jar-module={module.name}>
      <div className="flex h-[42px] items-center gap-0.5 px-1.5">
        {primary ? (
          <div className="flex h-[30px] min-w-0 flex-1 items-center overflow-hidden rounded-lg bg-muted/70 dark:bg-foreground/8">
            <RunnerActionButton
              action={primary}
              label={named ? module.name : primary.label}
              primary
              mono={named || !isJar}
              running={run?.running === true}
            />
            <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={configureLabel}
                    aria-expanded={editing}
                    aria-controls={editing ? drawerId : undefined}
                    onClick={() => onToggleDrawer("config")}
                    className={`flex h-full min-w-0 max-w-[min(104px,55%)] shrink-0 cursor-pointer items-center gap-1 px-1.5 text-2xs transition-colors hover:bg-foreground/7 aria-expanded:bg-foreground/7 ${FOCUS_RING} ${
                      configBadge ? "font-mono text-foreground" : "text-muted-foreground"
                    }`}
                  />
                }
              >
                {proxyBadge ? (
                  <ArrowRight className="size-2.5 shrink-0 opacity-60" aria-hidden="true" />
                ) : isJar && !configBadge ? (
                  <SlidersHorizontal className="size-3 shrink-0" aria-hidden="true" />
                ) : null}
                <span className="truncate">
                  {configBadge || (isJar ? copy.jarConfigureShort : copy.npmBackendPortShort)}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                {configTooltip ? `${configureLabel} · ${configTooltip}` : configureLabel}
              </TooltipPopup>
            </Tooltip>
          </div>
        ) : (
          moreButton
        )}
        {run?.running && (
          <RunnerIconButton
            label={stopLabel}
            disabled={!canRun}
            destructive
            onClick={() => actions.onStop(module.id, run.terminalId)}
          >
            <Square aria-hidden="true" />
          </RunnerIconButton>
        )}
        {run && (
          <RunnerIconButton
            label={terminalLabel}
            tooltip={`${terminalLabel} · ${formatRunBadge(run, copy)}`}
            onClick={() => actions.onOpenTerminal(run.terminalId)}
          >
            <Terminal aria-hidden="true" />
          </RunnerIconButton>
        )}
        {primary && moreButton}
        {!named && <RunnerHideButton onClick={actions.onHide} />}
      </div>
      {editing && (
        <div id={drawerId} className="mx-1.5 mb-1.5">
          <ModuleConfigEditor
            view={view}
            backendPortSuggestions={backendPortSuggestions}
            onChangeConfig={actions.onChangeConfig}
          />
        </div>
      )}
      {showingActions && secondary.length > 0 && (
        <div id={drawerId} className="mx-1.5 mb-1.5 space-y-1.5 rounded-lg bg-muted/45 p-2">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="min-w-0 truncate font-medium">{moreLabel}</span>
            {isJar ? (
              jarSummary?.full && (
                <span className="min-w-0 truncate font-mono">{jarSummary.full}</span>
              )
            ) : (
              <code className="shrink-0 font-mono">npm run</code>
            )}
          </div>
          <div className={isJar ? "grid grid-cols-2 gap-1" : "flex flex-wrap gap-1"}>
            {secondary.map((action) => (
              <RunnerActionButton
                key={action.command}
                action={action}
                mono={!isJar}
                running={run?.running === true && run.command === action.command}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function RightRailJarRunnerCard({
  canRun,
  busyKey,
  modules,
  error,
  onRunAll,
  onStopAll,
  ...actions
}: RunnerActions & {
  readonly canRun: boolean;
  readonly busyKey: string | null;
  readonly modules: ReadonlyArray<RunnerModuleView>;
  readonly error: string | null;
  readonly onRunAll: (command: "mvn-op" | "jar") => void;
  readonly onStopAll: () => void;
}) {
  const copy = useDockCopy();
  const listId = useId();
  const statusId = useId();
  const [expanded, setExpanded] = useState(false);
  const [openDrawer, setOpenDrawer] = useState<{
    readonly moduleId: string;
    readonly kind: RunnerDrawer;
  } | null>(null);

  if (modules.length === 0) return null;

  const isMultiModule = modules.length > 1;
  const includesNpm = modules.some((item) => !isJarModule(item.module));
  const title = includesNpm ? copy.runnerTitle : copy.jarRunner;
  const expandLabel = includesNpm ? copy.runnerExpand : copy.jarExpand;
  const collapseLabel = includesNpm ? copy.runnerCollapse : copy.jarCollapse;
  const jarModules = modules.filter((item) => isJarModule(item.module));
  const runningCount = modules.filter((item) => item.run?.running).length;
  const runningStatus = copy.jarRunningCount
    .replace("{running}", String(runningCount))
    .replace("{total}", String(modules.length));
  const disabled = !canRun || busyKey !== null;
  const batchDisabled =
    disabled ||
    jarModules.every((item) => item.run?.running) ||
    jarModules.some((item) => !validateJarRunnerModuleConfig(item.config).isValid);
  const showRows = !isMultiModule || expanded;
  const backendPortSuggestions = jarModules.flatMap(({ config, module }) => {
    const port = config.serverPort.trim();
    return port && validateJarRunnerModuleConfig(config).serverPortValid
      ? [{ label: module.name, port }]
      : [];
  });
  const HeaderChevron = expanded ? ChevronUp : ChevronDown;

  return (
    <TooltipProvider>
      <section
        data-custom-dock-jar-runner="inline"
        aria-label={title}
        className="dropdown-glass pointer-events-auto shrink-0 overflow-hidden rounded-2xl border border-border/75 bg-card/95 text-card-foreground shadow-sm"
      >
        {isMultiModule && (
          <header className="grid h-[34px] grid-cols-[minmax(0,1fr)_auto_auto] items-center">
            <button
              type="button"
              aria-label={expanded ? collapseLabel : expandLabel}
              aria-expanded={expanded}
              aria-controls={expanded ? listId : undefined}
              aria-describedby={statusId}
              onClick={() => {
                setExpanded(!expanded);
                setOpenDrawer(null);
              }}
              className={`col-span-full row-start-1 grid h-full cursor-pointer grid-cols-subgrid items-center rounded-xl text-left transition-colors hover:bg-muted/65 ${FOCUS_RING}`}
            >
              <span className="flex min-w-0 items-center gap-1.5 pl-2.5 text-xs font-semibold">
                <Zap className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{title}</span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 font-mono text-2xs font-normal text-muted-foreground tabular-nums">
                  <StatusDot running={runningCount > 0} />
                  <span aria-hidden="true">
                    {runningCount}/{modules.length}
                  </span>
                </span>
              </span>
              <HeaderChevron
                className="col-start-3 mx-2 size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
            </button>
            <span id={statusId} className="sr-only">
              {runningStatus}
            </span>
            <div className="z-10 col-start-2 row-start-1 flex items-center gap-0.5">
              {jarModules.length > 1 && (
                <>
                  <RunnerIconButton
                    label={copy.jarStartAllMvnOp}
                    disabled={batchDisabled}
                    onClick={() => onRunAll("mvn-op")}
                  >
                    <Play aria-hidden="true" />
                  </RunnerIconButton>
                  <RunnerIconButton
                    label={copy.jarStartAllJar}
                    disabled={batchDisabled}
                    onClick={() => onRunAll("jar")}
                  >
                    <Zap aria-hidden="true" />
                  </RunnerIconButton>
                </>
              )}
              {runningCount > 0 && (
                <RunnerIconButton
                  label={copy.jarStopAll}
                  disabled={!canRun}
                  destructive
                  onClick={onStopAll}
                >
                  <Square aria-hidden="true" />
                </RunnerIconButton>
              )}
              <RunnerHideButton onClick={actions.onHide} />
            </div>
          </header>
        )}
        {showRows && (
          <div
            id={listId}
            className={
              isMultiModule
                ? "max-h-96 divide-y divide-border/45 overflow-y-auto border-t border-border/50"
                : "max-h-96 overflow-y-auto"
            }
          >
            {modules.map((view) => (
              <RunnerModuleRow
                key={view.module.id}
                view={view}
                canRun={canRun}
                disabled={disabled}
                named={isMultiModule}
                drawer={openDrawer?.moduleId === view.module.id ? openDrawer.kind : null}
                backendPortSuggestions={backendPortSuggestions}
                actions={actions}
                onToggleDrawer={(kind) => {
                  const moduleId = view.module.id;
                  setOpenDrawer((current) =>
                    current?.moduleId === moduleId && current.kind === kind
                      ? null
                      : { moduleId, kind },
                  );
                }}
              />
            ))}
          </div>
        )}
        {error && (
          <p
            role="status"
            className="border-t border-border/50 px-3 py-2 text-2xs leading-snug text-destructive-foreground"
          >
            {error}
          </p>
        )}
      </section>
    </TooltipProvider>
  );
}
