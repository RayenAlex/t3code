import {
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryAccessSummary,
  type ProjectMemoryCategoryCounts,
  type ProjectMemoryEntry,
  type ProjectMemoryEvent,
  type ProjectMemoryEventEntryPreview,
  type ProjectMemoryGetFrozenSnapshotInput,
  type ProjectMemoryGetSummaryInput,
  type ProjectMemoryListEntriesInput,
  type ProjectMemoryListEntriesResult,
  type ProjectMemoryMode,
  type ProjectMemoryModeOrigin,
  type ProjectMemorySubscribeEventsInput,
} from "@t3tools/contracts/projectMemory";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { UserMemoryMode } from "@t3tools/contracts/userMemory";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "./connection/registry.ts";
import * as EnvironmentSupervisor from "./connection/supervisor.ts";
import { errorDisplayMessage } from "./errors/translatable.ts";
import { subscribeProjectMemoryEvents } from "./rpc/client.ts";
import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

const PROJECT_MEMORY_SOURCE_ISOLATION_REASONS = [
  "guest_share",
  "external_webhook",
  "link_origin",
  "scratch_project",
] as const;

const SOURCE_ISOLATION_REASON_SET: ReadonlySet<ProjectMemoryAccessDenialReason> = new Set(
  PROJECT_MEMORY_SOURCE_ISOLATION_REASONS,
);

const EMPTY_CATEGORY_COUNTS: ProjectMemoryCategoryCounts = {
  DECISIONS: 0,
  LESSONS: 0,
  INDEX: 0,
};

const QUERY_STALE_TIME_MS = 15_000;
const QUERY_IDLE_TTL_MS = 2 * 60_000;
// Outlives the query idle TTL so a mutation while unmounted still invalidates cached queries on remount.
const REVISION_SIGNAL_IDLE_TTL_MS = 10 * 60_000;

export interface ProjectMemoryTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

export interface ProjectMemoryThreadDeliveredSnapshot {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly revision: number;
  readonly entryCount: number;
  readonly entries: ReadonlyArray<ProjectMemoryEventEntryPreview>;
  readonly deliveredAt: IsoDateTime;
}

export interface ProjectMemoryThreadCaptureApplied {
  readonly seq: number;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly revision: number;
  readonly generation: number;
  readonly activeCount: number;
  readonly addedCount: number;
  readonly entries: ReadonlyArray<ProjectMemoryEventEntryPreview>;
  readonly categoryCounts: ProjectMemoryCategoryCounts;
  readonly appliedAt: IsoDateTime;
}

export interface ProjectMemoryThreadLiveState {
  readonly recordingRunId: RunId | null;
  readonly recordingStartedAt: IsoDateTime | null;
  readonly lastApplied: ProjectMemoryThreadCaptureApplied | null;
  readonly lastDelivered: ProjectMemoryThreadDeliveredSnapshot | null;
  readonly deliveredByRunId: ReadonlyMap<RunId, ProjectMemoryThreadDeliveredSnapshot>;
}

export const EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE: ProjectMemoryThreadLiveState = {
  recordingRunId: null,
  recordingStartedAt: null,
  lastApplied: null,
  lastDelivered: null,
  deliveredByRunId: new Map(),
};

const MAX_REMEMBERED_DELIVERED_RUNS_PER_THREAD = 32;

const UNKNOWN_PROJECT_MEMORY_RPC_RE = /Unknown request tag:\s*projectMemory\./i;

export const PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE = msg(
  "This environment's server does not support project memory yet. Update and restart its T3 Code server to enable it.",
);

export interface UserMemoryModeOption {
  readonly mode: UserMemoryMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}

export const USER_MEMORY_MODE_OPTIONS: ReadonlyArray<UserMemoryModeOption> = [
  {
    mode: "off",
    label: msg({ context: "project memory mode" })`Off`,
    description: msg("Do not inject or save user memory."),
  },
  {
    mode: "read-only",
    label: msg({ context: "project memory mode" })`Read-only`,
    description: msg("Inject saved user memory without allowing writes."),
  },
  {
    mode: "auto",
    label: msg({ context: "project memory mode" })`Auto`,
    description: msg("Inject user memory and allow agents to update preferences."),
  },
];

export const USER_MEMORY_MODE_LABELS: Readonly<Record<UserMemoryMode, string | Msg>> = {
  off: USER_MEMORY_MODE_OPTIONS[0]!.label,
  "read-only": USER_MEMORY_MODE_OPTIONS[1]!.label,
  auto: USER_MEMORY_MODE_OPTIONS[2]!.label,
};

export function isProjectMemoryUnsupportedServerError(error: unknown): boolean {
  if (typeof error === "string") {
    return UNKNOWN_PROJECT_MEMORY_RPC_RE.test(error);
  }
  if (error instanceof Error) {
    return (
      UNKNOWN_PROJECT_MEMORY_RPC_RE.test(error.message) ||
      (error.cause !== undefined && isProjectMemoryUnsupportedServerError(error.cause))
    );
  }
  if (error !== null && typeof error === "object") {
    const candidate = error as { readonly message?: unknown; readonly cause?: unknown };
    if (
      typeof candidate.message === "string" &&
      UNKNOWN_PROJECT_MEMORY_RPC_RE.test(candidate.message)
    ) {
      return true;
    }
    if (candidate.cause !== undefined) {
      return isProjectMemoryUnsupportedServerError(candidate.cause);
    }
  }
  return false;
}

export function formatProjectMemoryErrorMessage(
  error: unknown,
  resolve: M,
  fallback: string,
): string {
  if (isProjectMemoryUnsupportedServerError(error)) {
    return resolve(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE);
  }
  return (
    errorDisplayMessage(error, resolve) ??
    (error instanceof Error && error.message.trim().length > 0 ? error.message : fallback)
  );
}

function isProjectMemorySourceIsolationReason(
  reason: ProjectMemoryAccessDenialReason | null | undefined,
): boolean {
  return reason != null && SOURCE_ISOLATION_REASON_SET.has(reason);
}

export function isProjectMemoryAccessIsolated(
  access: ProjectMemoryAccessSummary | null | undefined,
): boolean {
  return access?.decision === "blocked" && isProjectMemorySourceIsolationReason(access.reason);
}

/**
 * Mode-only denials (`mode_off`, `mode_read_only`) still permit management actions such as
 * enabling memory, clearing, restoring, or importing; source isolation and scope denials do not.
 */
export function canManageProjectMemory(
  permitted: boolean,
  access?: ProjectMemoryAccessSummary | null,
): boolean {
  if (!permitted) return false;
  if (access == null || access.decision === "allowed") return true;
  return access.reason === "mode_off" || access.reason === "mode_read_only";
}

function clampPageLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 1;
  return Math.min(Math.max(Math.trunc(limit), 1), PROJECT_MEMORY_MAX_PAGE_LIMIT);
}

export function normalizeProjectMemoryListInput(
  input: ProjectMemoryListEntriesInput,
): ProjectMemoryListEntriesInput {
  const trimmedSearch = input.search?.trim().slice(0, PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS);
  return {
    projectId: input.projectId,
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.category === undefined ? {} : { category: input.category }),
    ...(trimmedSearch === undefined || trimmedSearch.length === 0 ? {} : { search: trimmedSearch }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    ...(input.limit === undefined ? {} : { limit: clampPageLimit(input.limit) }),
  };
}

function compareProjectMemoryEntries(left: ProjectMemoryEntry, right: ProjectMemoryEntry): number {
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt > right.updatedAt ? -1 : 1;
  }
  if (left.revision !== right.revision) {
    return right.revision - left.revision;
  }
  if (left.id !== right.id) {
    return left.id > right.id ? -1 : 1;
  }
  return 0;
}

/**
 * Merges a continuation page over held entries, deduplicating by entry id (incoming wins)
 * while preserving the server's `updatedAt DESC, revision DESC, id DESC` order.
 */
export function mergeProjectMemoryEntriesPage(
  held: ReadonlyArray<ProjectMemoryEntry>,
  incoming: ReadonlyArray<ProjectMemoryEntry>,
): ReadonlyArray<ProjectMemoryEntry> {
  if (held.length === 0) return incoming;
  if (incoming.length === 0) return held;
  const byId = new Map<string, ProjectMemoryEntry>();
  for (const entry of held) byId.set(entry.id, entry);
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort(compareProjectMemoryEntries);
}

function pageSeed(page: ProjectMemoryListEntriesResult | null): string | null {
  if (page === null) return null;
  return `${page.revision}:${page.generation}:${page.nextCursor ?? ""}`;
}

export interface ProjectMemoryPagerView {
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly firstPage: ProjectMemoryListEntriesResult | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly categoryCounts: ProjectMemoryCategoryCounts;
  readonly revision: number;
  readonly generation: number;
  readonly mode: ProjectMemoryMode | null;
  readonly modeOrigin: ProjectMemoryModeOrigin | null;
  readonly access: ProjectMemoryAccessSummary | null;
  readonly truncated: boolean;
  readonly updatedAt: IsoDateTime | null;
  readonly staleRevision: boolean;
  readonly isInitialLoading: boolean;
  readonly isRefreshing: boolean;
  readonly isLoadingMore: boolean;
  readonly canLoadMore: boolean;
  readonly error: unknown;
}

interface ProjectMemoryPagerContinuation {
  readonly seed: string;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly latestPage: ProjectMemoryListEntriesResult;
}

interface ProjectMemoryPagerState {
  readonly continuation: ProjectMemoryPagerContinuation | null;
  readonly loadingMore: boolean;
  readonly refreshing: boolean;
  readonly refreshes: number;
  readonly loadMoreError: unknown;
}

const INITIAL_PAGER_STATE: ProjectMemoryPagerState = {
  continuation: null,
  loadingMore: false,
  refreshing: false,
  refreshes: 0,
  loadMoreError: null,
};

export function createProjectMemoryPager<E>(
  firstPageAtom: Atom.Atom<AsyncResult.AsyncResult<ProjectMemoryListEntriesResult, E>>,
) {
  const state = Atom.make<ProjectMemoryPagerState>(INITIAL_PAGER_STATE);
  const derived = Atom.make((get) => {
    const firstResult = get(firstPageAtom);
    const firstPage = AsyncResult.getOrElse(firstResult, () => null);
    const current = get(state);
    const seed = pageSeed(firstPage);
    const continuation =
      seed !== null && current.continuation?.seed === seed ? current.continuation : null;
    const latestPage = continuation?.latestPage ?? firstPage;
    const nextCursor = latestPage?.nextCursor ?? null;
    const unavailable = firstResult.waiting || current.refreshing || current.loadingMore;
    const firstPageError = firstResult._tag === "Failure" ? Cause.squash(firstResult.cause) : null;
    return {
      firstResult,
      firstPage,
      seed,
      continuation,
      latestPage,
      nextCursor,
      unavailable,
      current,
      firstPageError,
    };
  });

  const view = Atom.make((get): ProjectMemoryPagerView => {
    const {
      firstResult,
      firstPage,
      continuation,
      latestPage,
      nextCursor,
      unavailable,
      current,
      firstPageError,
    } = get(derived);
    const entries =
      firstPage === null
        ? []
        : continuation === null
          ? firstPage.entries
          : mergeProjectMemoryEntriesPage(firstPage.entries, continuation.entries);
    const staleRevision =
      firstPage !== null &&
      continuation !== null &&
      (continuation.latestPage.revision !== firstPage.revision ||
        continuation.latestPage.generation !== firstPage.generation);
    return {
      entries,
      firstPage,
      nextCursor,
      hasMore: nextCursor !== null,
      totalCount: latestPage?.totalCount ?? 0,
      activeCount: latestPage?.activeCount ?? 0,
      archivedCount: latestPage?.archivedCount ?? 0,
      categoryCounts: latestPage?.categoryCounts ?? EMPTY_CATEGORY_COUNTS,
      revision: latestPage?.revision ?? 0,
      generation: latestPage?.generation ?? 0,
      mode: latestPage?.mode ?? null,
      modeOrigin: latestPage?.modeOrigin ?? null,
      access: latestPage?.access ?? null,
      truncated: latestPage?.truncated ?? false,
      updatedAt: latestPage?.updatedAt ?? null,
      staleRevision,
      isInitialLoading: firstPage === null && firstResult.waiting,
      isRefreshing: (firstPage !== null && firstResult.waiting) || current.refreshing,
      isLoadingMore: current.loadingMore,
      canLoadMore: nextCursor !== null && !unavailable,
      error: firstPageError ?? current.loadMoreError,
    };
  });

  return {
    view,
    reset(registry: AtomRegistry.AtomRegistry) {
      const current = registry.get(state);
      registry.set(state, {
        ...INITIAL_PAGER_STATE,
        refreshes: current.refreshes + 1,
      });
    },
    async refresh(registry: AtomRegistry.AtomRegistry, read: () => Promise<unknown>) {
      const current = registry.get(state);
      if (current.refreshing) return;
      registry.set(state, { ...current, refreshing: true, loadMoreError: null });
      let succeeded = false;
      try {
        await read();
        const result = registry.get(firstPageAtom);
        succeeded = result._tag === "Success" && !result.waiting;
      } finally {
        const latest = registry.get(state);
        registry.set(
          state,
          succeeded
            ? {
                ...latest,
                continuation: null,
                refreshing: false,
                refreshes: latest.refreshes + 1,
                loadMoreError: null,
              }
            : { ...latest, refreshing: false },
        );
      }
    },
    async loadMore(
      registry: AtomRegistry.AtomRegistry,
      readPage: (
        cursor: string,
      ) => Promise<AtomCommandResult<ProjectMemoryListEntriesResult, unknown>>,
    ) {
      const { seed, continuation, nextCursor, unavailable } = registry.get(derived);
      if (seed === null || nextCursor === null || unavailable) return;
      const current = registry.get(state);
      registry.set(state, { ...current, loadingMore: true, loadMoreError: null });
      try {
        const result = await readPage(nextCursor);
        const latest = registry.get(state);
        if (latest.refreshes !== current.refreshes) return;
        const currentSeed = pageSeed(
          AsyncResult.getOrElse(registry.get(firstPageAtom), () => null),
        );
        if (currentSeed !== seed) return;
        if (result._tag === "Failure") {
          registry.set(state, {
            ...latest,
            loadingMore: false,
            loadMoreError: squashAtomCommandFailure(result),
          });
          return result;
        }
        const mergedContinuation = mergeProjectMemoryEntriesPage(
          continuation?.entries ?? [],
          result.value.entries,
        );
        registry.set(state, {
          ...latest,
          loadingMore: false,
          loadMoreError: null,
          continuation: {
            seed,
            entries: mergedContinuation,
            latestPage: result.value,
          },
        });
        return result;
      } catch (error) {
        const latest = registry.get(state);
        if (latest.refreshes === current.refreshes) {
          registry.set(state, { ...latest, loadingMore: false, loadMoreError: error });
        }
        throw error;
      } finally {
        const latest = registry.get(state);
        if (latest.loadingMore) {
          registry.set(state, { ...latest, loadingMore: false });
        }
      }
    },
  };
}

function projectSignalKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return JSON.stringify([environmentId, projectId]);
}

function threadSignalKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return JSON.stringify([environmentId, threadId]);
}

function readSignalKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId?: ThreadId,
): string {
  return JSON.stringify([environmentId, projectId, threadId ?? null]);
}

function normalizeSubscribeEventsInput(
  input: ProjectMemorySubscribeEventsInput,
): ProjectMemorySubscribeEventsInput {
  return {
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
  };
}

function normalizeSummaryInput(input: ProjectMemoryGetSummaryInput): ProjectMemoryGetSummaryInput {
  return {
    projectId: input.projectId,
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
  };
}

function normalizeFrozenSnapshotInput(
  input: ProjectMemoryGetFrozenSnapshotInput,
): ProjectMemoryGetFrozenSnapshotInput {
  return {
    projectId: input.projectId,
    threadId: input.threadId,
    ...(input.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: input.providerInstanceId }),
  };
}

export function createProjectMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const projectRevisionFamily = Atom.family((key: string) =>
    Atom.make(0).pipe(
      Atom.setIdleTTL(REVISION_SIGNAL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:project-memory:revision-signal:${key}`),
    ),
  );

  const projectRevisionAtom = (environmentId: EnvironmentId, projectId: ProjectId) =>
    projectRevisionFamily(projectSignalKey(environmentId, projectId));

  const frozenSnapshotRevisionFamily = Atom.family((key: string) =>
    Atom.make(0).pipe(
      Atom.setIdleTTL(REVISION_SIGNAL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:project-memory:frozen-snapshot-signal:${key}`),
    ),
  );

  const frozenSnapshotRevisionAtom = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
  ) => frozenSnapshotRevisionFamily(readSignalKey(environmentId, projectId, threadId));

  const threadLiveStateFamily = Atom.family((key: string) =>
    Atom.make<ProjectMemoryThreadLiveState>(EMPTY_PROJECT_MEMORY_THREAD_LIVE_STATE).pipe(
      Atom.setIdleTTL(REVISION_SIGNAL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:project-memory:thread-live-state:${key}`),
    ),
  );

  const threadLiveStateAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
    threadLiveStateFamily(threadSignalKey(environmentId, threadId));

  let nextAppliedEventSeq = 0;
  // Coalesce duplicate or back-to-back events across subscriptions for the same project revision.
  const lastCaptureInvalidationByProject = new Map<string, string>();
  const lastRevisionEventKeyByProject = new Map<string, string>();

  const invalidateProject = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => {
    const signal = projectRevisionAtom(environmentId, projectId);
    registry.set(signal, registry.get(signal) + 1);
  };

  const applyIncomingEvent = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    event: ProjectMemoryEvent,
  ) => {
    switch (event.type) {
      case "snapshot_delivered": {
        const liveAtom = threadLiveStateAtom(environmentId, event.threadId);
        const current = registry.get(liveAtom);
        const delivered: ProjectMemoryThreadDeliveredSnapshot = {
          projectId: event.projectId,
          threadId: event.threadId,
          runId: event.runId ?? null,
          revision: event.revision,
          entryCount: event.entryCount,
          entries: event.entries,
          deliveredAt: event.deliveredAt,
        };
        let nextDeliveredByRunId = current.deliveredByRunId;
        if (event.runId != null) {
          const map = new Map(current.deliveredByRunId);
          map.delete(event.runId);
          map.set(event.runId, delivered);
          while (map.size > MAX_REMEMBERED_DELIVERED_RUNS_PER_THREAD) {
            const oldestKey = map.keys().next().value;
            if (oldestKey === undefined) break;
            map.delete(oldestKey);
          }
          nextDeliveredByRunId = map;
        }
        registry.set(liveAtom, {
          ...current,
          lastDelivered: delivered,
          deliveredByRunId: nextDeliveredByRunId,
        });
        const snapshotSignal = frozenSnapshotRevisionAtom(
          environmentId,
          event.projectId,
          event.threadId,
        );
        registry.set(snapshotSignal, registry.get(snapshotSignal) + 1);
        return;
      }
      case "capture_started": {
        const liveAtom = threadLiveStateAtom(environmentId, event.threadId);
        const current = registry.get(liveAtom);
        registry.set(liveAtom, {
          ...current,
          recordingRunId: event.runId,
          recordingStartedAt: event.startedAt,
        });
        return;
      }
      case "capture_applied": {
        const liveAtom = threadLiveStateAtom(environmentId, event.threadId);
        const current = registry.get(liveAtom);
        const alreadyAppliedThisRun =
          current.lastApplied !== null &&
          current.lastApplied.runId === event.runId &&
          current.lastApplied.revision === event.revision &&
          current.lastApplied.generation === event.generation;
        const nextApplied: ProjectMemoryThreadCaptureApplied = alreadyAppliedThisRun
          ? current.lastApplied
          : {
              seq: ++nextAppliedEventSeq,
              projectId: event.projectId,
              threadId: event.threadId,
              runId: event.runId,
              revision: event.revision,
              generation: event.generation,
              activeCount: event.activeCount,
              addedCount: event.addedCount,
              entries: event.entries,
              categoryCounts: event.categoryCounts,
              appliedAt: event.appliedAt,
            };
        registry.set(liveAtom, {
          ...current,
          recordingRunId: current.recordingRunId === event.runId ? null : current.recordingRunId,
          recordingStartedAt:
            current.recordingRunId === event.runId ? null : current.recordingStartedAt,
          lastApplied: nextApplied,
        });
        const pKey = projectSignalKey(environmentId, event.projectId);
        const revTag = `${event.revision}:${event.generation}`;
        if (lastCaptureInvalidationByProject.get(pKey) !== revTag) {
          lastCaptureInvalidationByProject.set(pKey, revTag);
          invalidateProject(registry, environmentId, event.projectId);
        }
        return;
      }
      case "capture_finished": {
        const liveAtom = threadLiveStateAtom(environmentId, event.threadId);
        const current = registry.get(liveAtom);
        if (current.recordingRunId === event.runId) {
          registry.set(liveAtom, {
            ...current,
            recordingRunId: null,
            recordingStartedAt: null,
          });
        }
        return;
      }
      case "revision_changed": {
        const pKey = projectSignalKey(environmentId, event.projectId);
        const revTag = `${event.revision}:${event.generation}`;
        const eventKey = `${revTag}:${event.activeCount}:${event.archivedCount}:${event.reason}:${event.updatedAt}`;
        if (event.reason === "capture") {
          if (lastCaptureInvalidationByProject.get(pKey) === revTag) {
            return;
          }
          lastCaptureInvalidationByProject.set(pKey, revTag);
        } else {
          if (lastRevisionEventKeyByProject.get(pKey) === eventKey) {
            return;
          }
          lastRevisionEventKeyByProject.set(pKey, eventKey);
          lastCaptureInvalidationByProject.delete(pKey);
        }
        invalidateProject(registry, environmentId, event.projectId);
        return;
      }
    }
  };

  const eventsSubscriptionAtomFamily = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:project-memory:events",
    idleTtlMs: QUERY_IDLE_TTL_MS,
    subscribe: (input: ProjectMemorySubscribeEventsInput) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* AtomRegistry.AtomRegistry;
          const {
            target: { environmentId },
          } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          return subscribeProjectMemoryEvents(normalizeSubscribeEventsInput(input)).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                applyIncomingEvent(registry, environmentId, event);
              }),
            ),
          );
        }),
      ),
  });

  const eventsSubscription = (target: ProjectMemoryTarget<ProjectMemorySubscribeEventsInput>) =>
    eventsSubscriptionAtomFamily({
      environmentId: target.environmentId,
      input: normalizeSubscribeEventsInput(target.input),
    });

  const invalidateOnMutationSuccess = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly projectId: ProjectId };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      invalidateProject(registry, target.environmentId, target.input.projectId);
    });

  const serialPerProject = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly projectId: ProjectId };
    }) => projectSignalKey(environmentId, input.projectId),
  };

  const getSummaryCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:get-summary",
    tag: WS_METHODS.projectMemoryGetSummary,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, normalizeSummaryInput(input)]),
    },
  });

  const getSummary = {
    ...getSummaryCommand,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: ProjectMemoryTarget<ProjectMemoryGetSummaryInput>,
    ) =>
      getSummaryCommand.run(registry, {
        environmentId: target.environmentId,
        input: normalizeSummaryInput(target.input),
      }),
  };

  const listEntriesCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:list-entries",
    tag: WS_METHODS.projectMemoryListEntries,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, normalizeProjectMemoryListInput(input)]),
    },
  });

  const listEntries = {
    ...listEntriesCommand,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: ProjectMemoryTarget<ProjectMemoryListEntriesInput>,
    ) =>
      listEntriesCommand.run(registry, {
        environmentId: target.environmentId,
        input: normalizeProjectMemoryListInput(target.input),
      }),
  };

  const getFrozenSnapshotCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:get-frozen-snapshot",
    tag: WS_METHODS.projectMemoryGetFrozenSnapshot,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, normalizeFrozenSnapshotInput(input)]),
    },
  });

  const getFrozenSnapshot = {
    ...getFrozenSnapshotCommand,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: ProjectMemoryTarget<ProjectMemoryGetFrozenSnapshotInput>,
    ) =>
      getFrozenSnapshotCommand.run(registry, {
        environmentId: target.environmentId,
        input: normalizeFrozenSnapshotInput(target.input),
      }),
  };

  const readRefreshSignalFamily = Atom.family((key: string) => {
    const [environmentId, projectId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      ProjectId,
      ThreadId | null,
    ];
    const revision = projectRevisionFamily(projectSignalKey(environmentId, projectId));
    const permitted = getSummary.permissionAtom(environmentId);
    const events = eventsSubscription({
      environmentId,
      input: {
        projectId,
        ...(threadId === null ? {} : { threadId }),
      },
    });
    return Atom.make((get) => {
      const isPermitted = get(permitted);
      if (isPermitted) {
        get(events);
      }
      return `${get(revision)}:${isPermitted ? 1 : 0}`;
    }).pipe(
      Atom.setIdleTTL(REVISION_SIGNAL_IDLE_TTL_MS),
      Atom.withLabel(
        `environment-data:project-memory:read-signal:${environmentId}:${projectId}:${threadId ?? "*"}`,
      ),
    );
  });

  const readRefreshSignalAtom = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId?: ThreadId,
  ) => readRefreshSignalFamily(readSignalKey(environmentId, projectId, threadId));

  const frozenSnapshotRefreshSignalFamily = Atom.family((key: string) => {
    const [environmentId, projectId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      ProjectId,
      ThreadId,
    ];
    const base = readRefreshSignalAtom(environmentId, projectId, threadId);
    const snapshotRev = frozenSnapshotRevisionAtom(environmentId, projectId, threadId);
    return Atom.make((get) => `${get(base)}:${get(snapshotRev)}`).pipe(
      Atom.setIdleTTL(REVISION_SIGNAL_IDLE_TTL_MS),
      Atom.withLabel(
        `environment-data:project-memory:frozen-snapshot-read-signal:${environmentId}:${projectId}:${threadId}`,
      ),
    );
  });

  const summaryQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:project-memory:summary",
    staleTimeMs: QUERY_STALE_TIME_MS,
    idleTtlMs: QUERY_IDLE_TTL_MS,
    refreshTrigger: ({ environmentId, input }: ProjectMemoryTarget<ProjectMemoryGetSummaryInput>) =>
      readRefreshSignalAtom(environmentId, input.projectId, input.threadId),
    execute: Effect.fnUntraced(function* (input: ProjectMemoryGetSummaryInput) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* getSummary.run(registry, { environmentId, input });
    }),
  });

  const entriesPageQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:project-memory:entries-page",
    staleTimeMs: QUERY_STALE_TIME_MS,
    idleTtlMs: QUERY_IDLE_TTL_MS,
    refreshTrigger: ({
      environmentId,
      input,
    }: ProjectMemoryTarget<ProjectMemoryListEntriesInput>) =>
      readRefreshSignalAtom(environmentId, input.projectId, input.threadId),
    execute: Effect.fnUntraced(function* (input: ProjectMemoryListEntriesInput) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* listEntries.run(registry, { environmentId, input });
    }),
  });

  const frozenSnapshotQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:project-memory:frozen-snapshot",
    staleTimeMs: QUERY_STALE_TIME_MS,
    idleTtlMs: QUERY_IDLE_TTL_MS,
    refreshTrigger: ({
      environmentId,
      input,
    }: ProjectMemoryTarget<ProjectMemoryGetFrozenSnapshotInput>) =>
      frozenSnapshotRefreshSignalFamily(
        readSignalKey(environmentId, input.projectId, input.threadId),
      ),
    execute: Effect.fnUntraced(function* (input: ProjectMemoryGetFrozenSnapshotInput) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* getFrozenSnapshot.run(registry, { environmentId, input });
    }),
  });

  const setMode = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:set-mode",
    tag: WS_METHODS.projectMemorySetMode,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const archiveEntry = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:archive-entry",
    tag: WS_METHODS.projectMemoryArchiveEntry,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const restoreEntry = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:restore-entry",
    tag: WS_METHODS.projectMemoryRestoreEntry,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const clear = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:clear",
    tag: WS_METHODS.projectMemoryClear,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const restoreCleared = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:restore-cleared",
    tag: WS_METHODS.projectMemoryRestoreCleared,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const purge = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:purge",
    tag: WS_METHODS.projectMemoryPurge,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const exportMarkdown = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:export-markdown",
    tag: WS_METHODS.projectMemoryExportMarkdown,
    scheduler: commandScheduler,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
    },
  });

  const importMarkdown = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-memory:import-markdown",
    tag: WS_METHODS.projectMemoryImportMarkdown,
    scheduler: commandScheduler,
    concurrency: serialPerProject,
    onSuccess: invalidateOnMutationSuccess,
  });

  const summary = (
    target: ProjectMemoryTarget<ProjectMemoryGetSummaryInput>,
    mountScope?: string,
  ) =>
    summaryQuery(
      { environmentId: target.environmentId, input: normalizeSummaryInput(target.input) },
      mountScope,
    );

  const entriesPage = (
    target: ProjectMemoryTarget<ProjectMemoryListEntriesInput>,
    mountScope?: string,
  ) =>
    entriesPageQuery(
      {
        environmentId: target.environmentId,
        input: normalizeProjectMemoryListInput(target.input),
      },
      mountScope,
    );

  const frozenSnapshot = (
    target: ProjectMemoryTarget<ProjectMemoryGetFrozenSnapshotInput>,
    mountScope?: string,
  ) =>
    frozenSnapshotQuery(
      { environmentId: target.environmentId, input: normalizeFrozenSnapshotInput(target.input) },
      mountScope,
    );

  return {
    summary,
    entriesPage,
    frozenSnapshot,
    getSummary,
    listEntries,
    getFrozenSnapshot,
    setMode,
    archiveEntry,
    restoreEntry,
    clear,
    restoreCleared,
    purge,
    exportMarkdown,
    importMarkdown,
    invalidateProject,
    eventsSubscription,
    threadLiveState: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ): Atom.Atom<ProjectMemoryThreadLiveState> => threadLiveStateAtom(environmentId, threadId),
    projectRevisionAtom: (environmentId: EnvironmentId, projectId: ProjectId): Atom.Atom<number> =>
      projectRevisionAtom(environmentId, projectId),
    permissions: {
      canRead: (environmentId: EnvironmentId | null) => getSummary.permissionAtom(environmentId),
      canSetMode: (environmentId: EnvironmentId | null) => setMode.permissionAtom(environmentId),
      canMutate: (environmentId: EnvironmentId | null) =>
        archiveEntry.permissionAtom(environmentId),
      canExportPreview: (environmentId: EnvironmentId | null, projectId: ProjectId) =>
        exportMarkdown.permissionAtom(environmentId, { projectId, writeManagedFile: false }),
      canExportManagedFile: (environmentId: EnvironmentId | null, projectId: ProjectId) =>
        exportMarkdown.permissionAtom(environmentId, { projectId, writeManagedFile: true }),
      canImport: (environmentId: EnvironmentId | null) =>
        importMarkdown.permissionAtom(environmentId),
    },
  };
}
