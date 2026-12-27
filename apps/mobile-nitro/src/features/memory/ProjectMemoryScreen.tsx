import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryEntry,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  PROJECT_MEMORY_CATEGORY_LABELS,
  PROJECT_MEMORY_FILTER_LABELS,
  PROJECT_MEMORY_FILTER_TABS,
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
  projectMemoryListInputForFilter,
  type ProjectMemoryFilterTab,
} from "../../state/projectMemory.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { Note, StatusRow } from "../settings/controls.tsx";

const NO_RESULT = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:project-memory-screen:none"),
);

interface ExtraEntriesPageState {
  readonly seed: string;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly nextCursor: string | null;
}

function entryFileLabel(relativePath: string, line?: number): string {
  return line === undefined ? relativePath : `${relativePath}:${line}`;
}

function isUnsupportedResult(result: AsyncResult.AsyncResult<unknown, unknown>): boolean {
  return (
    result._tag === "Failure" &&
    !Cause.hasInterruptsOnly(result.cause) &&
    isProjectMemoryUnsupportedServerError(Cause.squash(result.cause))
  );
}

function formatQueryError(result: AsyncResult.AsyncResult<unknown, unknown>): string | null {
  if (result._tag !== "Failure") return null;
  if (Cause.hasInterruptsOnly(result.cause)) {
    return mNow(msg("The connection dropped before this finished."));
  }
  return formatProjectMemoryErrorMessage(
    Cause.squash(result.cause),
    mNow,
    mNow(msg("The environment request failed.")),
  );
}

export function ProjectMemoryScreen() {
  const { environmentId, projectId, threadId, projectTitle } = useRoute()
    .params as DetailRoutes["ProjectMemory"];
  const theme = useTheme();
  const m = useMessages();

  const [filter, setFilter] = useState<ProjectMemoryFilterTab>("ALL");
  const [extraPageState, setExtraPageState] = useState<ExtraEntriesPageState | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isUpdatingMode, setIsUpdatingMode] = useState(false);

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(environmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(environmentId),
  );

  const summaryAtom = canRead
    ? projectMemoryEnvironment.summary({
        environmentId,
        input: {
          projectId,
          ...(threadId === undefined ? {} : { threadId }),
        },
      })
    : NO_RESULT;
  const listAtom = canRead
    ? projectMemoryEnvironment.entriesPage({
        environmentId,
        input: projectMemoryListInputForFilter({
          projectId,
          ...(threadId === undefined ? {} : { threadId }),
          filter,
        }),
      })
    : NO_RESULT;

  const summaryResult = useAtomValue(summaryAtom);
  // An isolated thread hears nothing from its project, and shows no other thread's warning.
  const loadedAccess = AsyncResult.getOrElse(summaryResult, () => null)?.access;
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
  const listResult = useAtomValue(listAtom);
  const refreshSummary = useAtomRefresh(summaryAtom);
  const refreshList = useAtomRefresh(listAtom);

  const summary = AsyncResult.getOrElse(summaryResult, () => null);
  const firstPage = AsyncResult.getOrElse(listResult, () => null);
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
  const serverUnsupported = isUnsupportedResult(summaryResult) || isUnsupportedResult(listResult);
  const isolated = isProjectMemoryAccessIsolated(access) || access?.reason === "remote_environment";
  const effectiveMode: ProjectMemoryMode =
    summary?.mode ?? firstPage?.mode ?? DEFAULT_PROJECT_MEMORY_MODE;
  const revision = summary?.revision ?? firstPage?.revision ?? 0;
  const activeCount = summary?.activeCount ?? firstPage?.activeCount ?? 0;
  const archivedCount = summary?.archivedCount ?? firstPage?.archivedCount ?? 0;
  const canEditMode =
    !serverUnsupported && !isolated && canManageProjectMemory(canSetModePerm, access);

  const refreshAll = () => {
    setExtraPageState(null);
    refreshSummary();
    refreshList();
  };

  const handleModeChange = async (mode: ProjectMemoryMode) => {
    if (!canEditMode || isUpdatingMode || mode === effectiveMode) return;
    setIsUpdatingMode(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectMemoryEnvironment.setMode,
      {
        environmentId,
        input: { projectId, mode },
      },
      { reportFailure: false },
    );
    setIsUpdatingMode(false);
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
    refreshAll();
  };

  const handleLoadMore = async () => {
    if (!canRead || nextCursor === null || pageSeed === null || isLoadingMore) return;
    setIsLoadingMore(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectMemoryEnvironment.listEntries,
      {
        environmentId,
        input: projectMemoryListInputForFilter({
          projectId,
          ...(threadId === undefined ? {} : { threadId }),
          filter,
          cursor: nextCursor,
        }),
      },
      { reportFailure: false },
    );
    setIsLoadingMore(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        alert(
          mNow(msg("Could not load more memory entries")),
          formatProjectMemoryErrorMessage(error, mNow, mNow(msg("An error occurred."))),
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

  const errorMessage = formatQueryError(listResult) ?? formatQueryError(summaryResult);
  const isInitialLoading = canRead && firstPage === null && listResult.waiting;

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={28}
      paddingHorizontal={16}
      background={theme.screen}
    >
      <GroupedSection>
        <View
          layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View layout={{ flex: 1, gap: 2 }}>
              {projectTitle ? (
                <Text
                  fontSize={17}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={1}
                >
                  {projectTitle}
                </Text>
              ) : null}
              <Text fontSize={13} color={theme.secondary}>
                {m(
                  msg`v${{ revision }} · ${{ activeCount }} active · ${{ archivedCount }} archived`,
                )}
              </Text>
            </View>
            <View
              layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}
              style={{ background: theme.subtle, cornerRadius: 12 }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {m(PROJECT_MEMORY_MODE_LABELS[effectiveMode])}
              </Text>
            </View>
          </View>
          {canEditMode ? (
            <View layout={{ flexDirection: "row", gap: 8 }}>
              {PROJECT_MEMORY_MODES.map((mode) => {
                const selected = effectiveMode === mode;
                return (
                  <Pressable
                    key={mode}
                    onPress={() => {
                      if (!isUpdatingMode) void handleModeChange(mode);
                    }}
                    layout={{
                      flex: 1,
                      alignItems: "center",
                      justifyContent: "center",
                      paddingTop: 8,
                      paddingBottom: 8,
                      paddingLeft: 10,
                      paddingRight: 10,
                    }}
                    style={{
                      background: selected ? theme.primary : theme.subtle,
                      cornerRadius: 12,
                      opacity: isUpdatingMode ? 0.6 : 1,
                    }}
                  >
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={selected ? theme.primaryForeground : theme.foreground}
                      numberOfLines={1}
                    >
                      {m(PROJECT_MEMORY_MODE_LABELS[mode])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      </GroupedSection>

      {captureNotice !== null && !serverUnsupported && noticeAllowed ? (
        <GroupedSection>
          <StatusRow
            title={m(msg("The last memory capture needs attention"))}
            line={`${m(projectMemoryCaptureNoticeLabel(captureNotice, null))} · ${formatProjectMemoryCaptureNotice(captureNotice)}`}
            lineTone="danger"
          />
        </GroupedSection>
      ) : null}

      {serverUnsupported ? (
        <GroupedSection>
          <View
            layout={{
              alignItems: "center",
              gap: 8,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 22,
              paddingBottom: 22,
            }}
          >
            <Icon name="lock.fill" size={22} color={theme.muted} />
            <Text fontSize={15} fontWeight="medium" color={theme.foreground} textAlign="center">
              {m(msg("Server update required"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} textAlign="center" numberOfLines={0}>
              {m(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)}
            </Text>
          </View>
        </GroupedSection>
      ) : !canRead ? (
        <GroupedSection>
          <View
            layout={{
              alignItems: "center",
              gap: 8,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 22,
              paddingBottom: 22,
            }}
          >
            <Icon name="lock.fill" size={22} color={theme.muted} />
            <Text fontSize={14} color={theme.secondary} textAlign="center" numberOfLines={0}>
              {m(msg("This connection lacks permission to access project memory."))}
            </Text>
          </View>
        </GroupedSection>
      ) : isolated ? (
        <GroupedSection>
          <View
            layout={{
              alignItems: "center",
              gap: 8,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 22,
              paddingBottom: 22,
            }}
          >
            <Icon name="lock.fill" size={22} color={theme.muted} />
            <Text fontSize={15} fontWeight="medium" color={theme.foreground} textAlign="center">
              {m(msg("Memory isolated"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} textAlign="center" numberOfLines={0}>
              {m(projectMemoryIsolationReasonLabel(access?.reason))}
            </Text>
          </View>
        </GroupedSection>
      ) : (
        <>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {PROJECT_MEMORY_FILTER_TABS.map((tab) => {
              const selected = filter === tab;
              return (
                <Pressable
                  key={tab}
                  onPress={() => {
                    setFilter(tab);
                    setExtraPageState(null);
                  }}
                  layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                  style={{
                    background: selected ? theme.primary : theme.groupedCard,
                    cornerRadius: 16,
                  }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="medium"
                    color={selected ? theme.primaryForeground : theme.secondary}
                  >
                    {m(PROJECT_MEMORY_FILTER_LABELS[tab])}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {errorMessage !== null ? (
            <GroupedSection>
              <View
                layout={{
                  gap: 12,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 14,
                  paddingBottom: 14,
                }}
              >
                <Note tone="danger">{errorMessage}</Note>
                <Button label={m(msg("Retry"))} compact onPress={refreshAll} />
              </View>
            </GroupedSection>
          ) : isInitialLoading ? (
            <Note>{m(msg("Loading project memory…"))}</Note>
          ) : entries.length === 0 ? (
            <GroupedSection>
              <View
                layout={{
                  alignItems: "center",
                  gap: 6,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 24,
                  paddingBottom: 24,
                }}
              >
                <Text fontSize={15} fontWeight="medium" color={theme.foreground} textAlign="center">
                  {filter === "ARCHIVED"
                    ? m(msg("No archived memory entries"))
                    : m(msg("No project memory entries yet"))}
                </Text>
                <Text fontSize={13} color={theme.secondary} textAlign="center" numberOfLines={0}>
                  {effectiveMode === "off"
                    ? m(
                        msg(
                          "Turn project memory to Read-only or Auto to use shared decisions, lessons, and index notes across threads.",
                        ),
                      )
                    : m(
                        msg(
                          "Verified decisions, lessons, and index notes will appear here in read-only Markdown.",
                        ),
                      )}
                </Text>
              </View>
            </GroupedSection>
          ) : (
            <>
              {entries.map((entry) => (
                <GroupedSection key={entry.id}>
                  <View
                    layout={{
                      gap: 10,
                      paddingLeft: 18,
                      paddingRight: 18,
                      paddingTop: 14,
                      paddingBottom: 14,
                    }}
                  >
                    <View
                      layout={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <View
                        layout={{
                          paddingLeft: 10,
                          paddingRight: 10,
                          paddingTop: 3,
                          paddingBottom: 3,
                        }}
                        style={{ background: theme.subtle, cornerRadius: 10 }}
                      >
                        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                          {m(PROJECT_MEMORY_CATEGORY_LABELS[entry.category])}
                        </Text>
                      </View>
                      {entry.status === "archived" ? (
                        <View
                          layout={{
                            paddingLeft: 8,
                            paddingRight: 8,
                            paddingTop: 3,
                            paddingBottom: 3,
                          }}
                          style={{ background: theme.subtle, cornerRadius: 10 }}
                        >
                          <Text fontSize={12} color={theme.secondary}>
                            {m(msg({ context: "project memory filter" })`Archived`)}
                          </Text>
                        </View>
                      ) : null}
                      <Text fontSize={12} color={theme.secondary}>
                        {m(msg`v${{ revision: entry.revision }}`)}
                      </Text>
                    </View>

                    <Text
                      fontSize={16}
                      fontWeight="semibold"
                      color={theme.foreground}
                      numberOfLines={0}
                    >
                      {entry.title}
                    </Text>

                    <Markdown text={entry.body} />

                    {entry.files.length > 0 || entry.tags.length > 0 ? (
                      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {entry.files.map((file) => {
                          const label = entryFileLabel(file.relativePath, file.line);
                          return (
                            <View
                              key={`${entry.id}:file:${label}`}
                              layout={{
                                paddingLeft: 8,
                                paddingRight: 8,
                                paddingTop: 3,
                                paddingBottom: 3,
                              }}
                              style={{ background: theme.subtle, cornerRadius: 8 }}
                            >
                              <Text fontSize={12} color={theme.secondary}>
                                {label}
                              </Text>
                            </View>
                          );
                        })}
                        {entry.tags.map((tag) => (
                          <View
                            key={`${entry.id}:tag:${tag}`}
                            layout={{
                              paddingLeft: 8,
                              paddingRight: 8,
                              paddingTop: 3,
                              paddingBottom: 3,
                            }}
                            style={{ background: theme.subtle, cornerRadius: 10 }}
                          >
                            <Text fontSize={12} color={theme.secondary}>
                              {`#${tag}`}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                </GroupedSection>
              ))}

              {nextCursor !== null ? (
                <Button
                  label={isLoadingMore ? m(msg("Loading…")) : m(msg("Load more"))}
                  fullWidth
                  disabled={isLoadingMore}
                  onPress={() => void handleLoadMore()}
                />
              ) : null}
            </>
          )}
        </>
      )}
    </ScrollPage>
  );
}
