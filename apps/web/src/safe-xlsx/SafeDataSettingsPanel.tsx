import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_SAFE_DATA_SETTINGS,
  type SafeDataConnectionsListResponse,
  type SafeDataHealthResponse,
  type SafeDataSettingsPatch,
  type SafeDataTier,
} from "@t3tools/contracts/safeData";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, RefreshCwIcon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { useState } from "react";
import { mSource, msg } from "gt-react";

import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { isSafeDataApiError, safeDataApi } from "./api";
import { type SafeDataListState, useSafeDataConnections } from "./inventory";
import { SafeDataConnectionsManager } from "./SafeDataConnectionsManager";
import { useSafeDatasetStore } from "./store";

const IDLE_HEALTH_ATOM = Atom.make(AsyncResult.initial<SafeDataHealthResponse, string>(false)).pipe(
  Atom.withLabel("web:safe-data:health:idle"),
);

const safeDataHealthAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    Effect.tryPromise({
      try: () => safeDataApi.health(environmentId),
      catch: (error: unknown) =>
        isSafeDataApiError(error) || error instanceof Error
          ? error.message
          : mSource(msg("Daemon unreachable")),
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web:safe-data:health:${environmentId}`)),
);

export function SafeDataSettingsPanel() {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";

  return (
    <SettingsPageContainer>
      {connected && environment ? (
        <EnvironmentSafeDataSettings
          key={environment.environmentId}
          environment={environment}
          projectScoped={projectScoped}
        />
      ) : (
        <SettingsSection {...setting("safe-data-protection")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to configure Safe Data protection and masking records.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentSafeDataSettings({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const readOnly = !canWriteSettings || projectScoped;
  const safeData = useEnvironmentSettings(environmentId, (settings) => settings.safeData);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const openRecordsPanel = useSafeDatasetStore((state) => state.openRecordsPanel);

  const healthAtom = safeDataHealthAtom(environmentId);
  const healthResult = useAtomValue(safeData.enabled ? healthAtom : IDLE_HEALTH_ATOM);
  const refreshHealth = useAtomRefresh(healthAtom);
  const connections = useSafeDataConnections(safeData.enabled, environmentId);

  const [endpointDraft, setEndpointDraft] = useState(safeData.daemonEndpoint);
  const [commandDraft, setCommandDraft] = useState(safeData.daemonCommand);
  const [dataDirDraft, setDataDirDraft] = useState(safeData.daemonDataDir);
  const [portDraft, setPortDraft] = useState(
    safeData.daemonPort === null ? "" : String(safeData.daemonPort),
  );

  const [syncedSnapshot, setSyncedSnapshot] = useState(
    `${safeData.daemonEndpoint}|${safeData.daemonCommand}|${safeData.daemonDataDir}|${safeData.daemonPort ?? ""}`,
  );
  const currentSnapshot = `${safeData.daemonEndpoint}|${safeData.daemonCommand}|${safeData.daemonDataDir}|${safeData.daemonPort ?? ""}`;
  if (syncedSnapshot !== currentSnapshot) {
    setSyncedSnapshot(currentSnapshot);
    setEndpointDraft(safeData.daemonEndpoint);
    setCommandDraft(safeData.daemonCommand);
    setDataDirDraft(safeData.daemonDataDir);
    setPortDraft(safeData.daemonPort === null ? "" : String(safeData.daemonPort));
  }

  const checkingHealth = safeData.enabled && healthResult.waiting;
  const activeHealth =
    safeData.enabled && healthResult._tag === "Success" ? healthResult.value : null;
  const activeHealthError =
    safeData.enabled && healthResult._tag === "Failure"
      ? String(Cause.squash(healthResult.cause))
      : null;

  const handleCheckHealth = () => {
    if (!safeData.enabled || checkingHealth) return;
    refreshHealth();
    connections.refresh();
  };

  const patchSafeData = (patch: SafeDataSettingsPatch) => {
    void updateSettings({ safeData: patch });
  };

  const tierOptions: ReadonlyArray<{ readonly value: SafeDataTier; readonly label: string }> = [
    { value: "L1", label: gt`L1 · Zero-egress (DuckDB local only)` },
    { value: "L2", label: gt`L2 · Cascade 5-layer masked extraction` },
  ];

  return (
    <>
      <SettingsSection
        {...setting("safe-data-protection")}
        headerAction={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!safeData.enabled}
            onClick={() => openRecordsPanel({ environmentId })}
            data-safe-settings-open-records="true"
          >
            <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
            <T>Open masking records</T>
          </Button>
        }
      >
        <SettingsRow
          {...setting("safe-data-enabled")}
          description={gt`Route .xlsx spreadsheets through the isolated local safe-data-daemon and block plain attachment uploads (fail-closed when unreachable).`}
          resetAction={
            !readOnly && safeData.enabled !== DEFAULT_SAFE_DATA_SETTINGS.enabled ? (
              <SettingResetButton
                ariaLabel={gt`Reset Safe Data protection to default`}
                onClick={() => patchSafeData({ enabled: DEFAULT_SAFE_DATA_SETTINGS.enabled })}
              />
            ) : null
          }
          control={
            <Switch
              disabled={readOnly}
              checked={safeData.enabled}
              onCheckedChange={(checked) => patchSafeData({ enabled: Boolean(checked) })}
              aria-label={gt`Enable Safe Data protection`}
              data-safe-setting-enabled="true"
            />
          }
          status={
            safeData.enabled ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  {checkingHealth ? (
                    <span>
                      <T>Checking safe-data-daemon…</T>
                    </span>
                  ) : activeHealth ? (
                    <span className="text-success-foreground">
                      <T>
                        Daemon online · PID <Var>{activeHealth.pid}</Var> · v
                        <Var>{activeHealth.version}</Var>
                      </T>
                    </span>
                  ) : (
                    <span className="text-destructive">
                      {activeHealthError ?? gt`Daemon unreachable (fail-closed)`}
                    </span>
                  )}
                  <Button type="button" size="xs" variant="ghost" onClick={handleCheckHealth}>
                    <RefreshCwIcon className="size-3" aria-hidden="true" />
                    <T>Check</T>
                  </Button>
                </div>
                <ConnectionsStatus state={connections.state} daemonOnline={activeHealth !== null} />
              </>
            ) : null
          }
        />

        <SettingsRow
          {...setting("safe-data-default-tier")}
          description={gt`Default security tier for newly ingested .xlsx workbooks. L1 keeps 100% of real data offline; L2 enables 5-layer masked Q-LLM extraction.`}
          resetAction={
            !readOnly && safeData.defaultTier !== DEFAULT_SAFE_DATA_SETTINGS.defaultTier ? (
              <SettingResetButton
                ariaLabel={gt`Reset default tier to L1`}
                onClick={() =>
                  patchSafeData({ defaultTier: DEFAULT_SAFE_DATA_SETTINGS.defaultTier })
                }
              />
            ) : null
          }
          control={
            <Select
              disabled={readOnly || !safeData.enabled}
              value={safeData.defaultTier}
              onValueChange={(value) => {
                if (value === "L1" || value === "L2") {
                  patchSafeData({ defaultTier: value });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Default Safe Data tier`}>
                <SelectValue>
                  {tierOptions.find((option) => option.value === safeData.defaultTier)?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {tierOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex items-center justify-between gap-4">
                      {option.label}
                      {safeData.defaultTier === option.value && <CheckIcon aria-hidden="true" />}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          {...setting("safe-data-block-siblings")}
          description={gt`Block .xls and .csv files from ordinary attachments and @file mentions when Safe Data protection is active.`}
          resetAction={
            !readOnly &&
            safeData.blockProtectedSpreadsheets !==
              DEFAULT_SAFE_DATA_SETTINGS.blockProtectedSpreadsheets ? (
              <SettingResetButton
                ariaLabel={gt`Reset spreadsheet blocking to default`}
                onClick={() =>
                  patchSafeData({
                    blockProtectedSpreadsheets:
                      DEFAULT_SAFE_DATA_SETTINGS.blockProtectedSpreadsheets,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              disabled={readOnly || !safeData.enabled}
              checked={safeData.blockProtectedSpreadsheets}
              onCheckedChange={(checked) =>
                patchSafeData({ blockProtectedSpreadsheets: Boolean(checked) })
              }
              aria-label={gt`Block .xls and .csv spreadsheets`}
            />
          }
        />

        <SettingsRow
          {...setting("safe-data-auto-start")}
          description={gt`Automatically start and supervise safe-data-daemon on the host outside ACP process trees.`}
          control={
            <Switch
              disabled={readOnly}
              checked={safeData.autoStartDaemon}
              onCheckedChange={(checked) => patchSafeData({ autoStartDaemon: Boolean(checked) })}
              aria-label={gt`Auto-start safe-data-daemon`}
            />
          }
        />
      </SettingsSection>

      {safeData.enabled && (
        <SettingsSection
          id="safe-data-connections"
          variant="plain"
          title={gt`Read-only database connections`}
          description={gt`The read-only connections that agents reach through db_schema and db_query_masked.`}
        >
          <div className="px-3 py-1 sm:px-4">
            <SafeDataConnectionsManager
              environmentId={environmentId}
              connections={
                connections.state._tag === "ready" ? connections.state.value.connections : []
              }
              loading={
                connections.state._tag === "loading" ||
                (connections.state._tag === "ready" && connections.state.refreshing)
              }
              error={connections.state._tag === "failed" ? connections.state.message : null}
              readOnly={readOnly}
              onConnectionsMutated={connections.refresh}
            />
          </div>
        </SettingsSection>
      )}

      <SettingsSection id="safe-data-daemon" title={gt`Daemon overrides`}>
        <SettingsRow
          id="safe-data-daemon-endpoint"
          title={gt`Daemon endpoint`}
          description={gt`Optional loopback HTTP override (e.g. http://127.0.0.1:8765). Leave empty to discover runtime.json automatically.`}
        >
          <div className="mt-2 max-w-md pb-3">
            <Input
              disabled={readOnly}
              value={endpointDraft}
              placeholder="http://127.0.0.1:8765"
              aria-label={gt`Daemon endpoint`}
              onChange={(event) => setEndpointDraft(event.target.value)}
              onBlur={() => {
                const next = endpointDraft.trim();
                if (next !== safeData.daemonEndpoint) patchSafeData({ daemonEndpoint: next });
              }}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          id="safe-data-daemon-command"
          title={gt`Daemon executable`}
          description={gt`Optional custom command or path for safe-data-daemon.`}
        >
          <div className="mt-2 max-w-md pb-3">
            <Input
              disabled={readOnly}
              value={commandDraft}
              placeholder="safe-data-daemon"
              aria-label={gt`Daemon executable`}
              onChange={(event) => setCommandDraft(event.target.value)}
              onBlur={() => {
                const next = commandDraft.trim();
                if (next !== safeData.daemonCommand) patchSafeData({ daemonCommand: next });
              }}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          id="safe-data-daemon-datadir"
          title={gt`Daemon data directory`}
          description={gt`Optional OS-native Vault & runtime.json directory (avoid /mnt/c under WSL2).`}
        >
          <div className="mt-2 max-w-md pb-3">
            <Input
              disabled={readOnly}
              value={dataDirDraft}
              placeholder={gt`OS default application support directory`}
              aria-label={gt`Daemon data directory`}
              onChange={(event) => setDataDirDraft(event.target.value)}
              onBlur={() => {
                const next = dataDirDraft.trim();
                if (next !== safeData.daemonDataDir) patchSafeData({ daemonDataDir: next });
              }}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          id="safe-data-daemon-port"
          title={gt`Daemon port`}
          description={gt`Optional loopback port when starting safe-data-daemon. Leave blank for automatic port selection.`}
        >
          <div className="mt-2 max-w-36 pb-3">
            <Input
              disabled={readOnly}
              inputMode="numeric"
              value={portDraft}
              placeholder={gt`Auto`}
              aria-label={gt`Daemon port`}
              onChange={(event) => setPortDraft(event.target.value)}
              onBlur={() => {
                const trimmed = portDraft.trim();
                if (!trimmed) {
                  if (safeData.daemonPort !== null) patchSafeData({ daemonPort: null });
                  return;
                }
                const parsed = Number.parseInt(trimmed, 10);
                if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
                  if (parsed !== safeData.daemonPort) patchSafeData({ daemonPort: parsed });
                } else {
                  setPortDraft(safeData.daemonPort === null ? "" : String(safeData.daemonPort));
                }
              }}
            />
          </div>
        </SettingsRow>
      </SettingsSection>
    </>
  );
}

function ConnectionsStatus({
  state,
  daemonOnline,
}: {
  readonly state: SafeDataListState<SafeDataConnectionsListResponse>;
  readonly daemonOnline: boolean;
}) {
  if (state._tag === "loading") {
    return (
      <div className="pt-1.5">
        <T>Checking database connections…</T>
      </div>
    );
  }
  if (state._tag !== "ready") return null;
  const count = state.value.connections.length;
  if (count === 0) {
    return daemonOnline ? (
      <div
        role="alert"
        data-safe-connections-warning="true"
        className="mt-1.5 flex max-w-2xl items-start gap-2 rounded-lg border border-warning/30 bg-warning/16 px-2.5 py-2 leading-relaxed text-warning-foreground"
      >
        <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>
          <T>
            0 database connections configured in connections.local.yaml. DB tools like db_schema
            will fail closed until read-only connections are added.
          </T>
        </span>
      </div>
    ) : null;
  }
  const summary = state.value.connections
    .map((connection) => `${connection.name} (${connection.dialect})`)
    .join(", ");
  return (
    <div className="pt-1.5 text-success-foreground">
      <T>
        <Var>{count}</Var> database connections · <Var>{summary}</Var>
      </T>
    </div>
  );
}
