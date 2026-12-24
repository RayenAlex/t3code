import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canManageProjectMemory,
  isProjectMemoryAccessIsolated,
} from "@t3tools/client-runtime/project-memory";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { PROJECT_MEMORY_MODES, type ProjectMemoryMode } from "@t3tools/contracts/projectMemory";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import { useClientSettings } from "../hooks/useSettings";
import { shortcutContextForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { mSource, useGT, useMessages } from "gt-react";
import { BookMarkedIcon, NetworkIcon, RotateCcwIcon, SettingsIcon, Trash2Icon } from "lucide-react";

import { readLocalApi } from "../localApi";
import { useRightPanelStore } from "../rightPanelStore";
import { PROJECT_MEMORY_MODE_LABELS, projectMemoryEnvironment } from "../state/projectMemory";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
} from "./settings/settingsSearch";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";
import { toastManager } from "./ui/toast";

const NO_SETTINGS_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];
const NO_PROJECT_MEMORY_ITEMS: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> =
  [];

/**
 * Every setting as a palette row, so settings get the palette's word starts and typo
 * tolerance. Its own hook so the compiler keeps the rows across keystrokes. Only a search
 * lists settings, so opening the palette does not translate them.
 */
export function useCommandPaletteSettingsItems(
  searching: boolean,
): ReadonlyArray<CommandPaletteActionItem> {
  const messages = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const requiresModifier = useClientSettings((settings) =>
    composerRequiresModifier(settings.sendShortcut, ""),
  );
  if (!searching) return NO_SETTINGS_ITEMS;
  return settingsForThisPlatform(availableSettingsSearchItems).map((item) => ({
    kind: "action",
    value: `setting:${item.id}`,
    // Matches the English and the displayed language, like the settings search.
    searchTerms: [
      item.title,
      SETTINGS_SECTION_LABELS[item.to],
      SETTINGS_NAV_LABELS[item.to],
      ...(item.searchTerms ?? []),
    ].flatMap((term) => [messages(term), mSource(term)]),
    title: messages(item.title),
    // The group is already headed "Settings"; the row names only its section.
    description: messages(SETTINGS_SECTION_LABELS[item.to]),
    ...(item.secondary ? { secondary: true } : {}),
    ...(item.keybindingCommand
      ? {
          shortcutCommand: item.keybindingCommand,
          shortcutContext: shortcutContextForCommand(keybindings, item.keybindingCommand, {
            context: { composerRequiresModifier: requiresModifier },
          }),
        }
      : {}),
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: item.to,
        hash: item.targetId ?? item.id,
        replace: pathname === item.to,
        hashScrollIntoView: false,
      });
    },
  }));
}

export function useCommandPaletteProjectMemoryItems(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly isScratchProject: boolean;
}): ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = input.threadRef?.environmentId ?? null;
  const projectId = input.projectId;
  const enabled =
    input.threadRef !== null &&
    projectId !== null &&
    environmentId !== null &&
    !input.isScratchProject;

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(environmentId),
  );
  const canMutatePerm = useAtomValue(projectMemoryEnvironment.permissions.canMutate(environmentId));

  const summaryQuery = useEnvironmentQuery(
    enabled && canRead
      ? projectMemoryEnvironment.summary({
          environmentId,
          input: { projectId, threadId: input.threadRef.threadId },
        })
      : null,
  );
  const setModeCommand = useAtomCommand(projectMemoryEnvironment.setMode, { reportFailure: false });
  const clearCommand = useAtomCommand(projectMemoryEnvironment.clear, { reportFailure: false });
  const restoreClearedCommand = useAtomCommand(projectMemoryEnvironment.restoreCleared, {
    reportFailure: false,
  });

  if (!enabled) return NO_PROJECT_MEMORY_ITEMS;

  const threadRef = input.threadRef;
  const summary = summaryQuery.data;
  const isolated =
    isProjectMemoryAccessIsolated(summary?.access) ||
    summary?.access.reason === "remote_environment";
  if (isolated) return NO_PROJECT_MEMORY_ITEMS;

  const canSetMode = canManageProjectMemory(canSetModePerm, summary?.access);
  const canMutate = canManageProjectMemory(canMutatePerm, summary?.access);
  const description = input.projectTitle ?? undefined;

  const reportError = (
    title: string,
    result: { readonly _tag: "Failure"; readonly cause: unknown },
  ) => {
    const error = squashAtomCommandFailure(result as never);
    toastManager.add({
      type: "error",
      title,
      description:
        errorDisplayMessage(error, messages) ??
        (error instanceof Error ? error.message : gt`An error occurred.`),
    });
  };

  const applyMode = async (mode: ProjectMemoryMode | null) => {
    const result = await setModeCommand({
      environmentId,
      input: { projectId, mode },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not update project memory mode`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title:
        mode === null
          ? gt`Project memory now inherits the environment default`
          : gt`Project memory set to ${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[mode]) }}`,
    });
  };

  const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    {
      kind: "action",
      value: "action:project-memory:open",
      searchTerms: ["project memory", "memory", "markdown", "decisions", "lessons", "index"],
      title: gt`Open project memory`,
      ...(description ? { description } : {}),
      icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().openProjectMemory(threadRef, {
          environmentId,
          projectId,
          activeTab: "markdown",
          markdownSubView: "rendered",
        });
      },
    },
    {
      kind: "action",
      value: "action:project-memory:graph",
      searchTerms: ["project memory", "star graph", "knowledge graph", "memory graph"],
      title: gt`Open project memory star graph`,
      ...(description ? { description } : {}),
      icon: <NetworkIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().openProjectMemory(threadRef, {
          environmentId,
          projectId,
          activeTab: "graph",
        });
      },
    },
  ];

  if (canSetMode) {
    const currentOrigin = summary?.modeOrigin ?? "default";
    const currentMode = summary?.mode ?? "off";
    items.push({
      kind: "submenu",
      value: "action:project-memory:mode",
      searchTerms: ["project memory", "mode", "off", "read-only", "auto", "inherit"],
      title: gt`Set project memory mode`,
      ...(description ? { description } : {}),
      icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <BookMarkedIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "action:project-memory:mode-options",
          label: gt`Project memory mode`,
          items: [
            ...PROJECT_MEMORY_MODES.map((mode): CommandPaletteActionItem => ({
              kind: "action",
              value: `action:project-memory:mode:${mode}`,
              searchTerms: ["project memory", "mode", mode],
              title: messages(PROJECT_MEMORY_MODE_LABELS[mode]),
              checked: currentOrigin === "project" && currentMode === mode,
              icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
              run: async () => applyMode(mode),
            })),
            {
              kind: "action",
              value: "action:project-memory:mode:inherit",
              searchTerms: ["project memory", "mode", "inherit", "default"],
              title: gt`Inherit environment default`,
              checked: currentOrigin !== "project",
              icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
              run: async () => applyMode(null),
            },
          ],
        },
      ],
    });
  }

  if (canMutate && summary && summary.activeCount > 0) {
    items.push({
      kind: "action",
      value: "action:project-memory:clear",
      searchTerms: ["project memory", "clear", "archive", "reset"],
      title: gt`Clear project memory`,
      ...(description ? { description } : {}),
      icon: <Trash2Icon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const api = readLocalApi();
        if (api) {
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(
              gt`Archive all active project memory entries for this project? You can restore them later.`,
            ),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
        }
        const result = await clearCommand({
          environmentId,
          input: { projectId, expectedRevision: summary.revision },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            reportError(gt`Could not clear project memory`, result);
          }
          return;
        }
        toastManager.add({
          type: "success",
          title: gt`Cleared active project memory`,
        });
      },
    });
  }

  if (canMutate && summary?.canRestoreClear) {
    items.push({
      kind: "action",
      value: "action:project-memory:restore-cleared",
      searchTerms: ["project memory", "restore", "undo", "clear"],
      title: gt`Restore cleared project memory`,
      ...(description ? { description } : {}),
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const result = await restoreClearedCommand({
          environmentId,
          input: { projectId, expectedRevision: summary.revision },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            reportError(gt`Could not restore cleared project memory`, result);
          }
          return;
        }
        toastManager.add({
          type: "success",
          title: gt`Restored cleared project memory`,
        });
      },
    });
  }

  return items;
}
