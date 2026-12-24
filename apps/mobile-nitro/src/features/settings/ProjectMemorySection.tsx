import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  canManageProjectMemory,
  formatProjectMemoryErrorMessage,
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE,
} from "@t3tools/client-runtime/project-memory";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { resolveProjectMemoryMode } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import {
  projectMemoryEnvironment,
  PROJECT_MEMORY_MODE_DESCRIPTIONS,
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryIsolationReasonLabel,
} from "../../state/projectMemory.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert } from "../../ui/uikit.ts";
import { ChoiceRow } from "./controls.tsx";

type Navigation = StackNavigationProp<SettingsRoutes & DetailRoutes>;
type ModeSelection = ProjectMemoryMode | "inherit";

const NO_RESULT = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:project-memory:none"),
);

export function ProjectMemorySection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { member } = props;
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const isScratch = member.isScratch === true;
  const serverConfig = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(member.environmentId) ?? null,
  );

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(member.environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(member.environmentId),
  );

  const summaryAtom =
    canRead && !isScratch
      ? projectMemoryEnvironment.summary({
          environmentId: member.environmentId,
          input: { projectId: member.id },
        })
      : NO_RESULT;
  const summaryResult = useAtomValue(summaryAtom);
  const refreshSummary = useAtomRefresh(summaryAtom);
  const summary = AsyncResult.getOrElse(summaryResult, () => null);
  const serverUnsupported =
    summaryResult._tag === "Failure" &&
    !Cause.hasInterruptsOnly(summaryResult.cause) &&
    isProjectMemoryUnsupportedServerError(Cause.squash(summaryResult.cause));
  const [isSavingMode, setIsSavingMode] = useState(false);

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

  const footerText = serverUnsupported
    ? m(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)
    : isolated
      ? m(projectMemoryIsolationReasonLabel(isScratch ? "scratch_project" : summary?.access.reason))
      : explicitOff
        ? m(msg("Explicitly turned off for this project."))
        : modeOrigin === "project"
          ? m(msg("Overridden for this project."))
          : modeOrigin === "inherit"
            ? m(msg("Inherited from environment setting."))
            : m(msg("Using built-in default (Auto)."));

  const applyMode = async (next: ModeSelection) => {
    if (!canEditMode || isSavingMode || next === selection) return;
    setIsSavingMode(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectMemoryEnvironment.setMode,
      {
        environmentId: member.environmentId,
        input: {
          projectId: member.id,
          mode: next === "inherit" ? null : next,
        },
      },
      { reportFailure: false },
    );
    setIsSavingMode(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        alert(
          mNow(msg("Could not update project memory mode")),
          formatProjectMemoryErrorMessage(error, mNow, mNow(msg("An error occurred."))),
        );
      }
      return;
    }
    refreshSummary();
  };

  return (
    <GroupedSection title={props.title} footer={footerText}>
      <ChoiceRow
        title={m(msg`Inherit (${{ mode: m(PROJECT_MEMORY_MODE_LABELS[envDefaultMode]) }})`)}
        description={m(msg("Use the environment default for project memory."))}
        selected={selection === "inherit"}
        disabled={!canEditMode || isSavingMode}
        onPress={() => void applyMode("inherit")}
      />
      {PROJECT_MEMORY_MODES.map((mode) => (
        <ChoiceRow
          key={mode}
          title={m(PROJECT_MEMORY_MODE_LABELS[mode])}
          description={m(PROJECT_MEMORY_MODE_DESCRIPTIONS[mode])}
          selected={selection === mode}
          disabled={!canEditMode || isSavingMode}
          onPress={() => void applyMode(mode)}
        />
      ))}
      <GroupedRow
        icon="brain"
        title={m(msg("Browse project memory"))}
        subtitle={
          isolated
            ? m(
                projectMemoryIsolationReasonLabel(
                  isScratch ? "scratch_project" : summary?.access.reason,
                ),
              )
            : canRead
              ? m(msg`v${{ revision }} · ${{ activeCount }} active · ${{ archivedCount }} archived`)
              : m(msg("This connection lacks permission to access project memory."))
        }
        chevron
        disabled={!canRead || isScratch}
        onPress={() =>
          navigation.push("ProjectMemory", {
            environmentId: member.environmentId,
            projectId: member.id,
            projectTitle: member.title,
          })
        }
      />
    </GroupedSection>
  );
}
