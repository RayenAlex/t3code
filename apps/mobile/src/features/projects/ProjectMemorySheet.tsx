import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  canManageProjectMemory,
  formatProjectMemoryErrorMessage,
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  mergeProjectMemoryEntriesPage,
  formatProjectMemoryCaptureNotice,
  NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  projectMemoryCaptureNoticeLabel,
  PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE,
} from "@t3tools/client-runtime/project-memory";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryEntry,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import {
  PROJECT_MEMORY_CATEGORY_LABELS,
  PROJECT_MEMORY_FILTER_LABELS,
  PROJECT_MEMORY_FILTER_TABS,
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
  projectMemoryListInputForFilter,
  type ProjectMemoryFilterTab,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";

export type ProjectMemoryRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId;
  readonly projectTitle?: string;
};

interface ExtraEntriesPageState {
  readonly seed: string;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly nextCursor: string | null;
}

function entryFileLabel(relativePath: string, line?: number): string {
  return line === undefined ? relativePath : `${relativePath}:${line}`;
}

export function ProjectMemorySheet({ route }: StaticScreenProps<ProjectMemoryRouteParams>) {
  const { environmentId, projectId, threadId, projectTitle } = route.params;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const markdownStyles = useMarkdownPreviewStyles();

  const [filter, setFilter] = useState<ProjectMemoryFilterTab>("ALL");
  const [extraPageState, setExtraPageState] = useState<ExtraEntriesPageState | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isUpdatingMode, setIsUpdatingMode] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(environmentId),
  );

  const summaryQuery = useEnvironmentQuery(
    canRead
      ? projectMemoryEnvironment.summary({
          environmentId,
          input: {
            projectId,
            ...(threadId === undefined ? {} : { threadId }),
          },
        })
      : null,
  );
  // An isolated thread hears nothing from its project, and shows no other thread's warning.
  const loadedAccess = summaryQuery.data?.access;
  const noticeAllowed =
    canRead &&
    loadedAccess?.decision === "allowed" &&
    !isProjectMemoryAccessIsolated(loadedAccess) &&
    loadedAccess?.reason !== "remote_environment";
  const captureNotice = useAtomValue(
    noticeAllowed
      ? projectMemoryEnvironment.captureNotice(environmentId, projectId)
      : NO_PROJECT_MEMORY_CAPTURE_NOTICE,
  );
  const firstPageInput = projectMemoryListInputForFilter({
    projectId,
    ...(threadId === undefined ? {} : { threadId }),
    filter,
  });
  const listQuery = useEnvironmentQuery(
    canRead
      ? projectMemoryEnvironment.entriesPage({
          environmentId,
          input: firstPageInput,
        })
      : null,
  );
  const listEntriesCommand = useAtomCommand(projectMemoryEnvironment.listEntries, {
    reportFailure: false,
  });
  const setModeCommand = useAtomCommand(projectMemoryEnvironment.setMode, {
    reportFailure: false,
  });

  const summary = summaryQuery.data;
  const firstPage = listQuery.data;
  const pageSeed =
    firstPage === null
      ? null
      : `${filter}:${firstPage.revision}:${firstPage.generation}:${firstPage.nextCursor ?? ""}`;
  const matchingExtra =
    pageSeed !== null && extraPageState?.seed === pageSeed ? extraPageState : null;
  const entries =
    firstPage === null
      ? []
      : matchingExtra === null
        ? firstPage.entries
        : mergeProjectMemoryEntriesPage(firstPage.entries, matchingExtra.entries);
  const nextCursor =
    matchingExtra !== null ? matchingExtra.nextCursor : (firstPage?.nextCursor ?? null);

  const access = summary?.access ?? firstPage?.access ?? null;
  const serverUnsupported =
    isProjectMemoryUnsupportedServerError(summaryQuery.error) ||
    isProjectMemoryUnsupportedServerError(listQuery.error);
  const isolated = isProjectMemoryAccessIsolated(access) || access?.reason === "remote_environment";
  const effectiveMode: ProjectMemoryMode =
    summary?.mode ?? firstPage?.mode ?? DEFAULT_PROJECT_MEMORY_MODE;
  const revision = summary?.revision ?? firstPage?.revision ?? 0;
  const activeCount = summary?.activeCount ?? firstPage?.activeCount ?? 0;
  const archivedCount = summary?.archivedCount ?? firstPage?.archivedCount ?? 0;
  const canEditMode =
    !serverUnsupported && !isolated && canManageProjectMemory(canSetModePerm, access);

  const handleModeChange = async (mode: ProjectMemoryMode) => {
    if (!canEditMode || isUpdatingMode || mode === effectiveMode) return;
    setIsUpdatingMode(true);
    const result = await setModeCommand({
      environmentId,
      input: { projectId, mode },
    });
    setIsUpdatingMode(false);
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
    setExtraPageState(null);
    summaryQuery.refresh();
    listQuery.refresh();
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    setExtraPageState(null);
    summaryQuery.refresh();
    listQuery.refresh();
    setIsRefreshing(false);
  };

  const handleLoadMore = async () => {
    if (!canRead || nextCursor === null || pageSeed === null || isLoadingMore) return;
    setIsLoadingMore(true);
    const result = await listEntriesCommand({
      environmentId,
      input: projectMemoryListInputForFilter({
        projectId,
        ...(threadId === undefined ? {} : { threadId }),
        filter,
        cursor: nextCursor,
      }),
    });
    setIsLoadingMore(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not load more memory entries`,
          formatProjectMemoryErrorMessage(error, messages, gt`An error occurred.`),
        );
      }
      return;
    }
    setExtraPageState((previous) => {
      const priorEntries = previous?.seed === pageSeed ? previous.entries : [];
      return {
        seed: pageSeed,
        entries: mergeProjectMemoryEntriesPage(priorEntries, result.value.entries),
        nextCursor: result.value.nextCursor,
      };
    });
  };

  const modeOptions = PROJECT_MEMORY_MODES.map((mode) => ({
    value: mode,
    label: messages(PROJECT_MEMORY_MODE_LABELS[mode]),
  }));

  const errorMessage = listQuery.error ?? summaryQuery.error;
  const isInitialLoading = canRead && firstPage === null && listQuery.isPending;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Project memory`} onClose={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />}
          contentContainerClassName="gap-4 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
        >
          <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
            <View className="flex-row items-center justify-between gap-2">
              <View className="min-w-0 flex-1">
                {projectTitle ? (
                  <Text className="text-base font-t3-semibold text-foreground" numberOfLines={1}>
                    {projectTitle}
                  </Text>
                ) : null}
                <Text className="text-xs text-foreground-muted">
                  {gt`v${{ revision }} · ${{ activeCount }} active · ${{ archivedCount }} archived`}
                </Text>
              </View>
              <View className="rounded-full bg-subtle px-2.5 py-1">
                <Text className="text-xs font-t3-medium text-foreground">
                  {messages(PROJECT_MEMORY_MODE_LABELS[effectiveMode])}
                </Text>
              </View>
            </View>
            {canEditMode ? (
              <SegmentedControl
                size="compact"
                variant="card"
                options={modeOptions}
                selected={effectiveMode}
                onSelect={(mode) => void handleModeChange(mode)}
              />
            ) : null}
          </View>

          {captureNotice !== null && !serverUnsupported && noticeAllowed ? (
            <Notice
              tone="warning"
              title={gt`The last memory capture needs attention`}
              message={`${messages(projectMemoryCaptureNoticeLabel(captureNotice, null))} · ${formatProjectMemoryCaptureNotice(captureNotice)}`}
            />
          ) : null}

          {serverUnsupported ? (
            <View className="items-center gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-4 py-6">
              <SymbolView
                name="exclamationmark.shield"
                size={22}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-center text-sm font-t3-medium text-foreground">
                <T>Server update required</T>
              </Text>
              <Text className="text-center text-sm text-foreground-muted">
                {messages(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)}
              </Text>
            </View>
          ) : !canRead ? (
            <View className="items-center gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-4 py-6">
              <SymbolView
                name="exclamationmark.shield"
                size={22}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-center text-sm text-foreground-muted">
                <T>This connection lacks permission to access project memory.</T>
              </Text>
            </View>
          ) : isolated ? (
            <View className="items-center gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-4 py-6">
              <SymbolView
                name="exclamationmark.shield"
                size={22}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-center text-sm font-t3-medium text-foreground">
                <T>Memory isolated</T>
              </Text>
              <Text className="text-center text-sm text-foreground-muted">
                {messages(projectMemoryIsolationReasonLabel(access?.reason))}
              </Text>
            </View>
          ) : (
            <>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerClassName="gap-2 py-0.5"
              >
                {PROJECT_MEMORY_FILTER_TABS.map((tab) => {
                  const selected = filter === tab;
                  return (
                    <Pressable
                      key={tab}
                      accessibilityRole="tab"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setFilter(tab);
                        setExtraPageState(null);
                      }}
                      className={cn(
                        "rounded-full border px-3.5 py-1.5",
                        selected
                          ? "border-primary bg-primary"
                          : "border-border-subtle bg-grouped-card",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-xs font-t3-medium",
                          selected ? "text-primary-foreground" : "text-foreground-muted",
                        )}
                      >
                        {messages(PROJECT_MEMORY_FILTER_LABELS[tab])}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              {errorMessage ? (
                <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
                  <Text className="text-sm text-danger-foreground">{errorMessage}</Text>
                  <Button
                    label={gt`Retry`}
                    size="compact"
                    tone="secondary"
                    onPress={handleRefresh}
                  />
                </View>
              ) : isInitialLoading ? (
                <View className="items-center py-10">
                  <AppActivityIndicator />
                </View>
              ) : entries.length === 0 ? (
                <View className="items-center gap-1.5 rounded-2xl border border-border-subtle bg-grouped-card px-4 py-8">
                  <Text className="text-sm font-t3-medium text-foreground">
                    {filter === "ARCHIVED" ? (
                      <T>No archived memory entries</T>
                    ) : (
                      <T>No project memory entries yet</T>
                    )}
                  </Text>
                  <Text className="text-center text-xs text-foreground-muted">
                    {effectiveMode === "off" ? (
                      <T>
                        Turn project memory to Read-only or Auto to use shared decisions, lessons,
                        and index notes across threads.
                      </T>
                    ) : (
                      <T>
                        Verified decisions, lessons, and index notes will appear here in read-only
                        Markdown.
                      </T>
                    )}
                  </Text>
                </View>
              ) : (
                <View className="gap-3">
                  {entries.map((entry) => (
                    <View
                      key={entry.id}
                      className="gap-2.5 rounded-2xl border border-border-subtle bg-grouped-card p-4"
                    >
                      <View className="flex-row flex-wrap items-center gap-2">
                        <View className="rounded-full bg-subtle px-2.5 py-0.5">
                          <Text className="text-xs font-t3-medium text-foreground">
                            {messages(PROJECT_MEMORY_CATEGORY_LABELS[entry.category])}
                          </Text>
                        </View>
                        {entry.status === "archived" ? (
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text className="text-xs text-foreground-muted">
                              <T>Archived</T>
                            </Text>
                          </View>
                        ) : null}
                        <Text className="text-xs text-foreground-muted">
                          {gt`v${{ revision: entry.revision }}`}
                        </Text>
                      </View>

                      <Text className="text-base font-t3-semibold text-foreground">
                        {entry.title}
                      </Text>

                      <SelectableMarkdownText
                        markdown={entry.body}
                        textStyle={markdownStyles.nativeTextStyle}
                      />

                      {entry.files.length > 0 || entry.tags.length > 0 ? (
                        <View className="flex-row flex-wrap gap-1.5 pt-1">
                          {entry.files.map((file) => {
                            const label = entryFileLabel(file.relativePath, file.line);
                            return (
                              <View
                                key={`${entry.id}:file:${label}`}
                                className="rounded-md bg-subtle px-2 py-0.5"
                              >
                                <Text className="font-mono text-xs text-foreground-muted">
                                  {label}
                                </Text>
                              </View>
                            );
                          })}
                          {entry.tags.map((tag) => (
                            <View
                              key={`${entry.id}:tag:${tag}`}
                              className="rounded-full border border-border-subtle px-2 py-0.5"
                            >
                              <Text className="text-xs text-foreground-muted">{`#${tag}`}</Text>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ))}

                  {nextCursor !== null ? (
                    <Button
                      label={gt`Load more`}
                      tone="secondary"
                      fullWidth
                      loading={isLoadingMore}
                      onPress={() => void handleLoadMore()}
                    />
                  ) : null}
                </View>
              )}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
