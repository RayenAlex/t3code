import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  canManageProjectMemory,
  formatProjectMemoryErrorMessage,
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  formatProjectMemoryCaptureNotice,
  NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  projectMemoryCaptureNoticeLabel,
  PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE,
} from "@t3tools/client-runtime/project-memory";
import {
  projectMemoryExtractionTarget,
  projectMemoryHttpGrantLock,
  projectMemoryHttpGrantPatch,
  textGeneratorIsPlainHttp,
} from "@t3tools/client-runtime/text-generators";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { resolveProjectMemoryMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  PROJECT_MEMORY_MODE_DESCRIPTIONS,
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { useProviderAccounts } from "./providers";
import { SettingsSection } from "./components/SettingsSection";
import { textGeneratorCommands } from "./textGenerators";

type ModeSelection = ProjectMemoryMode | "inherit";

export function ProjectMemorySection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { member } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const serverConfig = useEnvironmentServerConfig(member.environmentId);
  const isScratch = member.isScratch === true;

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(member.environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(member.environmentId),
  );

  const summaryQuery = useEnvironmentQuery(
    canRead && !isScratch
      ? projectMemoryEnvironment.summary({
          environmentId: member.environmentId,
          input: { projectId: member.id },
        })
      : null,
  );
  // An isolated project hears nothing project-wide, and shows no warning of its own.
  const loadedAccess = summaryQuery.data?.access;
  const noticeAllowed =
    canRead &&
    !isScratch &&
    loadedAccess?.decision === "allowed" &&
    !isProjectMemoryAccessIsolated(loadedAccess) &&
    loadedAccess?.reason !== "remote_environment";
  const captureNotice = useAtomValue(
    noticeAllowed
      ? projectMemoryEnvironment.captureNotice(member.environmentId, member.id)
      : NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  );
  const providerEnvironment = useProviderAccounts().environments.find(
    ({ environmentId }) => environmentId === member.environmentId,
  );
  const setModeCommand = useAtomCommand(projectMemoryEnvironment.setMode, {
    reportFailure: false,
  });
  const [isSavingMode, setIsSavingMode] = useState(false);

  const summary = summaryQuery.data;
  const serverUnsupported = isProjectMemoryUnsupportedServerError(summaryQuery.error);
  const fallbackResolved = serverConfig
    ? resolveProjectMemoryMode(serverConfig.settings, member.id)
    : null;
  const effectiveMode: ProjectMemoryMode =
    summary?.mode ?? fallbackResolved?.mode ?? DEFAULT_PROJECT_MEMORY_MODE;
  const modeOrigin = summary?.modeOrigin ?? fallbackResolved?.origin ?? "default";
  const explicitOff = summary?.explicitOff ?? fallbackResolved?.explicitOff ?? false;
  const isolated =
    isScratch ||
    isProjectMemoryAccessIsolated(summary?.access) ||
    summary?.access.reason === "remote_environment";

  const canEditMode =
    !serverUnsupported && !isolated && canManageProjectMemory(canSetModePerm, summary?.access);
  const selection: ModeSelection = modeOrigin === "project" ? effectiveMode : "inherit";
  const envDefaultMode: ProjectMemoryMode =
    serverConfig?.settings.projectMemoryMode ?? DEFAULT_PROJECT_MEMORY_MODE;

  const activeCount = summary?.activeCount ?? 0;
  const archivedCount = summary?.archivedCount ?? 0;
  const revision = summary?.revision ?? 0;

  const extraction =
    serverUnsupported || isolated
      ? null
      : projectMemoryExtractionTarget(
          providerEnvironment?.config,
          serverConfig
            ? resolveProjectSettings(serverConfig.settings, member.id).settings
                .textGenerationModelSelection
            : null,
          messages,
        );
  const grantLock =
    providerEnvironment === undefined ? null : projectMemoryHttpGrantLock(providerEnvironment);

  const footerText =
    captureNotice !== null && noticeAllowed
      ? `${messages(projectMemoryCaptureNoticeLabel(captureNotice, extraction))} · ${formatProjectMemoryCaptureNotice(captureNotice)}`
      : serverUnsupported
        ? messages(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)
        : isolated
          ? messages(
              projectMemoryIsolationReasonLabel(
                isScratch ? "scratch_project" : summary?.access.reason,
              ),
            )
          : explicitOff
            ? gt`Explicitly turned off for this project.`
            : modeOrigin === "project"
              ? gt`Overridden for this project.`
              : modeOrigin === "inherit"
                ? gt`Inherited from environment setting.`
                : gt`Using built-in default (Auto).`;

  const applyMode = async (next: ModeSelection) => {
    if (!canEditMode || isSavingMode || next === selection) return;
    setIsSavingMode(true);
    const result = await setModeCommand({
      environmentId: member.environmentId,
      input: {
        projectId: member.id,
        mode: next === "inherit" ? null : next,
      },
    });
    setIsSavingMode(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not update project memory mode`,
          formatProjectMemoryErrorMessage(error, messages, gt`An error occurred.`),
        );
      }
      return;
    }
    summaryQuery.refresh();
  };

  return (
    <SettingsSection title={props.title} footer={footerText}>
      <ListChoiceRow
        label={gt`Inherit (${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[envDefaultMode]) }})`}
        description={gt`Use the environment default for project memory.`}
        selected={selection === "inherit"}
        disabled={!canEditMode || isSavingMode}
        onPress={() => void applyMode("inherit")}
      />
      {PROJECT_MEMORY_MODES.map((mode) => (
        <ListChoiceRow
          key={mode}
          label={messages(PROJECT_MEMORY_MODE_LABELS[mode])}
          description={messages(PROJECT_MEMORY_MODE_DESCRIPTIONS[mode])}
          selected={selection === mode}
          separated
          disabled={!canEditMode || isSavingMode}
          onPress={() => void applyMode(mode)}
        />
      ))}
      {extraction === null || !extraction.supported ? null : (
        <ScopedSettingSwitch
          icon="brain"
          label={gt`Allow ${{ name: extraction.name }} to extract project memory`}
          description={
            (extraction.grant === undefined
              ? gt`Memory extraction is cancelled until this HTTP text generator is allowed. Allowing it covers every project. It sends the project title, your notes, existing memory entries, and checkpoint file stats.`
              : gt`Allowed for every project. It sends the project title, your notes, existing memory entries, and checkpoint file stats.` +
                (extraction.grant.includeConversationSummary
                  ? gt` It also sends redacted, truncated excerpts of user and assistant messages.`
                  : gt` It does not read the conversation.`)) +
            (textGeneratorIsPlainHttp(extraction.generator.baseUrl)
              ? gt` This address is plain http://, so what it sends is unencrypted.`
              : "")
          }
          targets={
            providerEnvironment === undefined
              ? []
              : [
                  {
                    environment: providerEnvironment,
                    on: extraction.grant !== undefined,
                    blocked: { on: grantLock, off: grantLock },
                  },
                ]
          }
          write={(environment, on) =>
            textGeneratorCommands.update(
              environment.environmentId,
              projectMemoryHttpGrantPatch(
                extraction.id,
                on
                  ? {
                      kind: extraction.generator.kind,
                      baseUrl: extraction.generator.baseUrl,
                      includeConversationSummary: false,
                    }
                  : null,
              ),
            )
          }
        />
      )}
      <ListActionRow
        icon="brain"
        label={gt`Browse project memory`}
        description={
          isolated
            ? messages(
                projectMemoryIsolationReasonLabel(
                  isScratch ? "scratch_project" : summary?.access.reason,
                ),
              )
            : canRead
              ? gt`v${{ revision }} · ${{ activeCount }} active · ${{ archivedCount }} archived`
              : gt`This connection lacks permission to access project memory.`
        }
        disabled={!canRead || isScratch}
        onPress={() =>
          navigation.navigate("ProjectMemory", {
            environmentId: member.environmentId,
            projectId: member.id,
            projectTitle: member.title,
          })
        }
      />
    </SettingsSection>
  );
}
