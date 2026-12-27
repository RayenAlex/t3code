import { useAtomValue } from "@effect/atom-react";
import {
  canManageProjectMemory,
  formatProjectMemoryErrorMessage,
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  projectMemoryCaptureNoticeLabel,
  PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE,
} from "@t3tools/client-runtime/project-memory";
import {
  projectMemoryExtractionTarget,
  projectMemoryHttpGrantFor,
  projectMemoryHttpGrantLockFor,
  textGeneratorDisplayName,
  textGeneratorIsPlainHttp,
} from "@t3tools/client-runtime/text-generators";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ProjectMemoryHttpGrant,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { resolveProjectMemoryMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { RotateCcwIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { readLocalApi } from "../../localApi";
import { useEnvironmentScope } from "../../state/session";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useServerConfigs } from "../../state/entities";
import { useClientSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatFullTimestamp } from "../../timestampFormat";
import {
  PROJECT_MEMORY_MODE_DESCRIPTIONS,
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

type ModeSelection = ProjectMemoryMode | "inherit";

function isModeSelection(value: unknown): value is ModeSelection {
  return value === "inherit" || value === "off" || value === "read-only" || value === "auto";
}

export function ProjectMemorySettings(props: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const serverConfigs = useServerConfigs();
  const member = props.members[0];

  const environmentId = member?.environmentId ?? null;
  const projectId = member?.id ?? null;
  const isScratch = member?.isScratch === true;

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(environmentId),
  );
  const canMutatePerm = useAtomValue(projectMemoryEnvironment.permissions.canMutate(environmentId));

  const summaryQuery = useEnvironmentQuery(
    canRead && environmentId !== null && projectId !== null && !isScratch
      ? projectMemoryEnvironment.summary({
          environmentId,
          input: { projectId },
        })
      : null,
  );
  // An isolated project hears nothing project-wide, and shows no warning of its own.
  const loadedAccess = summaryQuery.data?.access;
  const isolatedBeforeRender =
    isScratch ||
    isProjectMemoryAccessIsolated(loadedAccess) ||
    loadedAccess?.reason === "remote_environment";
  const noticeAllowed =
    canRead &&
    environmentId !== null &&
    projectId !== null &&
    loadedAccess?.decision === "allowed" &&
    !isolatedBeforeRender;
  const captureNotice = useAtomValue(
    noticeAllowed
      ? projectMemoryEnvironment.captureNotice(environmentId, projectId)
      : NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const setModeCommand = useAtomCommand(projectMemoryEnvironment.setMode, { reportFailure: false });
  const clearCommand = useAtomCommand(projectMemoryEnvironment.clear, { reportFailure: false });
  const restoreClearedCommand = useAtomCommand(projectMemoryEnvironment.restoreCleared, {
    reportFailure: false,
  });
  const purgeCommand = useAtomCommand(projectMemoryEnvironment.purge, { reportFailure: false });

  const [busyAction, setBusyAction] = useState<"mode" | "clear" | "restore" | "purge" | null>(null);

  if (!member || !environmentId || !projectId) return null;

  const summary = summaryQuery.data;
  const serverConfig = serverConfigs.get(environmentId);
  const fallbackResolved = serverConfig
    ? resolveProjectMemoryMode(serverConfig.settings, projectId)
    : null;
  const effectiveMode: ProjectMemoryMode =
    summary?.mode ?? fallbackResolved?.mode ?? DEFAULT_PROJECT_MEMORY_MODE;
  const modeOrigin = summary?.modeOrigin ?? fallbackResolved?.origin ?? "default";
  const explicitOff = summary?.explicitOff ?? fallbackResolved?.explicitOff ?? false;
  const serverUnsupported = isProjectMemoryUnsupportedServerError(summaryQuery.error);
  const isolated =
    isScratch ||
    isProjectMemoryAccessIsolated(summary?.access) ||
    summary?.access.reason === "remote_environment";

  const canEditMode =
    !serverUnsupported && !isolated && canManageProjectMemory(canSetModePerm, summary?.access);
  const canMutate =
    !serverUnsupported && !isolated && canManageProjectMemory(canMutatePerm, summary?.access);
  const selection: ModeSelection = modeOrigin === "project" ? effectiveMode : "inherit";
  const envDefaultMode: ProjectMemoryMode =
    serverConfig?.settings.projectMemoryMode ?? DEFAULT_PROJECT_MEMORY_MODE;

  const reportError = (
    title: string,
    result: { readonly _tag: "Failure"; readonly cause: unknown },
  ) => {
    const error = squashAtomCommandFailure(result as never);
    toastManager.add({
      type: "error",
      title,
      description: formatProjectMemoryErrorMessage(error, messages, gt`An error occurred.`),
    });
  };

  const applyMode = async (next: ModeSelection) => {
    if (!canEditMode || busyAction !== null) return;
    setBusyAction("mode");
    const result = await setModeCommand({
      environmentId,
      input: {
        projectId,
        mode: next === "inherit" ? null : next,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not update project memory mode`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title:
        next === "inherit"
          ? gt`Project memory now inherits the environment default`
          : gt`Project memory set to ${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[next]) }}`,
    });
  };

  const handleClear = async () => {
    if (!canMutate || busyAction !== null) return;
    const api = readLocalApi();
    if (api) {
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          gt`Archive all active project memory entries for this project? You can restore them later.`,
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setBusyAction("clear");
    const result = await clearCommand({
      environmentId,
      input: {
        projectId,
        ...(summary ? { expectedRevision: summary.revision } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not clear project memory`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: result.value.clearedCount },
        {
          one: part`Cleared ${{ count: result.value.clearedCount }} active memory entry`,
          other: part`Cleared ${{ count: result.value.clearedCount }} active memory entries`,
        },
      )}`,
    });
  };

  const handleRestoreCleared = async () => {
    if (!canMutate || busyAction !== null) return;
    setBusyAction("restore");
    const result = await restoreClearedCommand({
      environmentId,
      input: {
        projectId,
        ...(summary ? { expectedRevision: summary.revision } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not restore cleared project memory`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: result.value.restoredCount },
        {
          one: part`Restored ${{ count: result.value.restoredCount }} memory entry`,
          other: part`Restored ${{ count: result.value.restoredCount }} memory entries`,
        },
      )}`,
    });
  };

  const handlePurge = async () => {
    if (!canMutate || busyAction !== null) return;
    const api = readLocalApi();
    if (api) {
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          gt`Permanently delete all active and archived project memory entries for "${{ title: member.title }}"? This cannot be undone.`,
          { variant: "destructive" },
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setBusyAction("purge");
    const result = await purgeCommand({
      environmentId,
      input: {
        projectId,
        confirmProjectId: projectId,
        ...(summary ? { expectedRevision: summary.revision } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not permanently purge project memory`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Permanently purged project memory`,
    });
  };

  const modeStatus = serverUnsupported
    ? messages(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)
    : isolated
      ? messages(
          projectMemoryIsolationReasonLabel(isScratch ? "scratch_project" : summary?.access.reason),
        )
      : explicitOff
        ? gt`Explicitly turned off for this project.`
        : modeOrigin === "project"
          ? gt`Overridden for this project.`
          : modeOrigin === "inherit"
            ? gt`Inherited from environment setting.`
            : gt`Using built-in default (Auto).`;

  const activeCount = summary?.activeCount ?? 0;
  const archivedCount = summary?.archivedCount ?? 0;
  const revision = summary?.revision ?? 0;
  const canRestoreClear = summary?.canRestoreClear === true;

  return (
    <SettingsSection id="project-memory" title={gt`Project memory`}>
      {captureNotice === null || !noticeAllowed ? null : (
        <SettingsRow
          title={gt`The last memory capture needs attention`}
          description={`${messages(
            projectMemoryCaptureNoticeLabel(
              captureNotice,
              serverConfig
                ? projectMemoryExtractionTarget(
                    serverConfig,
                    resolveProjectSettings(serverConfig.settings, projectId).settings
                      .textGenerationModelSelection,
                    messages,
                  )
                : null,
            ),
          )} · ${formatFullTimestamp(captureNotice.at, timestampFormat)}`}
        />
      )}
      <SettingsRow
        title={gt`Memory mode`}
        description={gt`Share verified decisions, lessons, and index notes across threads in this project.`}
        status={modeStatus}
        resetAction={
          modeOrigin === "project" ? (
            <SettingResetButton
              ariaLabel={gt`Reset project memory mode to inherit environment default`}
              disabled={!canEditMode || busyAction !== null}
              onClick={() => void applyMode("inherit")}
            />
          ) : null
        }
        control={
          <Select
            value={selection}
            disabled={!canEditMode || busyAction !== null}
            onValueChange={(value) => {
              if (!isModeSelection(value)) return;
              void applyMode(value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Project memory mode`}>
              <SelectValue>
                {selection === "inherit"
                  ? gt`Inherit (${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[envDefaultMode]) }})`
                  : messages(PROJECT_MEMORY_MODE_LABELS[selection])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="inherit">
                <div className="grid gap-0.5">
                  <span className="font-medium">
                    <T>Inherit environment default</T>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {gt`Currently ${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[envDefaultMode]) }}.`}
                  </span>
                </div>
              </SelectItem>
              {PROJECT_MEMORY_MODES.map((mode) => (
                <SelectItem key={mode} value={mode} className="min-w-64">
                  <div className="grid gap-0.5">
                    <span className="font-medium">
                      {messages(PROJECT_MEMORY_MODE_LABELS[mode])}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {messages(PROJECT_MEMORY_MODE_DESCRIPTIONS[mode])}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {serverUnsupported || isolated ? null : (
        <ProjectMemoryExtractionRow
          environmentId={environmentId}
          selection={
            serverConfig
              ? resolveProjectSettings(serverConfig.settings, projectId).settings
                  .textGenerationModelSelection
              : null
          }
        />
      )}
      <SettingsRow
        title={gt`Stored memory`}
        description={
          serverUnsupported
            ? messages(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)
            : isolated
              ? messages(
                  projectMemoryIsolationReasonLabel(
                    isScratch ? "scratch_project" : summary?.access.reason,
                  ),
                )
              : gt`Revision v${{ revision }} · ${{ activeCount }} active · ${{ archivedCount }} archived.`
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {canRestoreClear ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canMutate || busyAction !== null}
                onClick={() => void handleRestoreCleared()}
              >
                <RotateCcwIcon aria-hidden />
                <T>Restore cleared</T>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={!canMutate || activeCount === 0 || busyAction !== null}
              onClick={() => void handleClear()}
            >
              <T>Clear active</T>
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={
                !canMutate || (activeCount === 0 && archivedCount === 0) || busyAction !== null
              }
              onClick={() => void handlePurge()}
            >
              <Trash2Icon aria-hidden />
              <T>Purge permanently</T>
            </Button>
          </div>
        }
      />
    </SettingsSection>
  );
}

/** The HTTP text generator set to extract memory, and whether it is allowed to. A grant covers
 * every project, so this row reads the same wherever the project settings are opened. */
export function ProjectMemoryExtractionRow({
  environmentId,
  selection,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const serverConfig = useServerConfigs().get(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const policy = useManagedPolicy(environmentId);
  const settings = serverConfig?.settings;
  const generator =
    settings === undefined || selection === null
      ? undefined
      : textGeneratorForSelection(settings, selection.instanceId);
  if (settings === undefined || selection === null || generator === undefined) return null;
  const grant = projectMemoryHttpGrantFor(settings, selection.instanceId, generator);
  const name = textGeneratorDisplayName(generator, messages);
  // An older server drops a grant patch, so it offers no switch that would only look like it worked.
  const lock =
    serverConfig?.environment.capabilities.projectMemoryHttpGrants !== true
      ? messages(
          projectMemoryHttpGrantLockFor({
            honorsGrants: false,
            canManage: true,
            managedLock: null,
          }),
        )
      : projectMemoryHttpGrantLockFor({
          honorsGrants: true,
          canManage: canManageProviders,
          managedLock:
            policy !== undefined && isManagedSettingPath(policy, "projectMemoryHttpGrants")
              ? msg`Managed by ${{ organization: policy.organization }}.`
              : null,
        });
  const disabled = lock !== null;
  const save = (next: ProjectMemoryHttpGrant | null) =>
    updateSettings({ projectMemoryHttpGrants: { [selection.instanceId]: next } });
  const unencrypted = textGeneratorIsPlainHttp(generator.baseUrl);
  return (
    <SettingsRow
      title={gt`Memory extraction model`}
      description={
        <>
          {grant === undefined
            ? gt`${{ name }} is an HTTP text generator, so memory extraction is cancelled until it is allowed. Allowing it covers every project, and it sends the project title, your notes, existing memory entries, and checkpoint file stats.`
            : gt`${{ name }} extracts project memory for every project. It sends the project title, your notes, existing memory entries, and checkpoint file stats.`}
          {grant?.includeConversationSummary
            ? gt` It also sends redacted, truncated excerpts of user and assistant messages.`
            : grant !== undefined
              ? gt` It does not read the conversation.`
              : null}
          {unencrypted
            ? gt` This address is plain http://, so what it sends is unencrypted.`
            : null}
          {grant !== undefined
            ? gt` Changing the generator's address or kind ends this permission.`
            : null}
          {lock === null ? null : ` ${messages(lock)}`}
        </>
      }
      control={
        serverConfig?.environment.capabilities.projectMemoryHttpGrants === true ? (
          <div className="flex flex-col items-end gap-2">
            <Switch
              checked={grant !== undefined}
              disabled={disabled}
              onCheckedChange={(on) =>
                save(
                  on
                    ? {
                        kind: generator.kind,
                        baseUrl: generator.baseUrl,
                        includeConversationSummary: false,
                      }
                    : null,
                )
              }
              aria-label={gt`Allow ${{ name }} to extract project memory`}
            />
            {grant !== undefined ? (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  size="sm"
                  checked={grant.includeConversationSummary}
                  disabled={disabled}
                  onCheckedChange={(on) => save({ ...grant, includeConversationSummary: on })}
                  aria-label={gt`Include conversation excerpts for ${{ name }}`}
                />
                <T>Also send conversation excerpts</T>
              </label>
            ) : null}
          </div>
        ) : null
      }
    />
  );
}
