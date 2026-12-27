import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS,
  ProjectMemoryEntryId,
  type ProjectMemoryActiveEntry,
  type ProjectMemoryArchivedEntry,
  type ProjectMemoryEntry,
  type ProjectMemoryCaptureAppliedEvent,
  type ProjectMemoryCaptureFinishedEvent,
  type ProjectMemoryCaptureFinishedOutcome,
  type ProjectMemoryCaptureStateReason,
  type ProjectMemoryEvent,
  type ProjectMemoryExportMarkdownResult,
  type ProjectMemoryGetFrozenSnapshotResult,
  type ProjectMemoryImportMarkdownResult,
  type ProjectMemoryLastCaptureState,
  type ProjectMemoryListEntriesInput,
  type ProjectMemoryListEntriesResult,
  type ProjectMemorySummary,
} from "@t3tools/contracts/projectMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./connection/model.ts";
import { EnvironmentNotRegisteredError, EnvironmentRegistry } from "./connection/registry.ts";
import { EnvironmentSupervisor } from "./connection/supervisor.ts";
import type { RpcSession } from "./rpc/session.ts";
import { runAtomCommand } from "./state/runtime.ts";
import {
  canManageProjectMemory,
  createProjectMemoryEnvironmentAtoms,
  createProjectMemoryPager,
  isProjectMemoryAccessIsolated,
  mergeProjectMemoryEntriesPage,
  type ProjectMemoryCaptureLiveState,
  PROJECT_MEMORY_CAPTURE_REASON_LABELS,
  PROJECT_MEMORY_UNGRANTED_HTTP_ROUTE_LABEL,
  projectMemoryCaptureNoticeLabel,
  reduceProjectMemoryCaptureEvent,
  resolveProjectMemoryCaptureNotice,
  normalizeProjectMemoryListInput,
} from "./projectMemory.ts";

vi.mock("./state/session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-remote");
const TUNNEL_ENV = EnvironmentId.make("env-tunnel");
const OFFLINE_ENV = EnvironmentId.make("env-offline");

const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const THREAD_1 = ThreadId.make("thread-1");
const PROVIDER_INSTANCE = ProviderInstanceId.make("claude-default");

function authSessionWithScopes(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3-test",
    },
    scopes: [...scopes],
    permissions: [...scopes],
  };
}

function makeConnectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
    ...overrides,
  };
}

function makeActiveEntry(
  id: string,
  overrides: Partial<ProjectMemoryActiveEntry> = {},
): ProjectMemoryActiveEntry {
  return {
    id: ProjectMemoryEntryId.make(id),
    projectId: PROJECT_A,
    category: "DECISIONS",
    title: `Decision ${id}`,
    body: `Body for ${id}`,
    tags: ["architecture"],
    files: [{ relativePath: "packages/client-runtime/src/projectMemory.ts", line: 1 }],
    source: {
      kind: "capture",
      projectId: PROJECT_A,
      threadId: THREAD_1,
      capturedAt: "2026-06-01T10:00:00.000Z",
    },
    revision: 1,
    generation: 1,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:00:00.000Z",
    status: "active",
    ...overrides,
  };
}

function makeArchivedEntry(
  id: string,
  overrides: Partial<ProjectMemoryArchivedEntry> = {},
): ProjectMemoryArchivedEntry {
  const { status: _status, ...base } = makeActiveEntry(id);
  return {
    ...base,
    status: "archived",
    archivedAt: "2026-06-01T11:00:00.000Z",
    archiveReason: "manual",
    ...overrides,
  };
}

function makeSummary(overrides: Partial<ProjectMemorySummary> = {}): ProjectMemorySummary {
  return {
    projectId: PROJECT_A,
    mode: "auto",
    modeOrigin: "project",
    explicitOff: false,
    revision: 1,
    generation: 1,
    activeCount: 2,
    archivedCount: 1,
    categoryCounts: { DECISIONS: 1, LESSONS: 1, INDEX: 0 },
    canRestoreClear: false,
    access: { decision: "allowed", reason: null },
    updatedAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeListResult(
  entries: ReadonlyArray<ProjectMemoryEntry>,
  overrides: Partial<ProjectMemoryListEntriesResult> = {},
): ProjectMemoryListEntriesResult {
  return {
    projectId: PROJECT_A,
    mode: "auto",
    modeOrigin: "project",
    revision: 1,
    generation: 1,
    entries,
    nextCursor: null,
    totalCount: entries.length,
    activeCount: entries.filter((entry) => entry.status === "active").length,
    archivedCount: entries.filter((entry) => entry.status === "archived").length,
    categoryCounts: { DECISIONS: entries.length, LESSONS: 0, INDEX: 0 },
    truncated: false,
    access: { decision: "allowed", reason: null },
    updatedAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeFrozenSnapshotResult(
  overrides: Partial<ProjectMemoryGetFrozenSnapshotResult> = {},
): ProjectMemoryGetFrozenSnapshotResult {
  return {
    projectId: PROJECT_A,
    threadId: THREAD_1,
    mode: "auto",
    access: { decision: "allowed", reason: null },
    snapshot: {
      environmentId: LOCAL_ENV,
      projectId: PROJECT_A,
      threadId: THREAD_1,
      providerInstanceId: PROVIDER_INSTANCE,
      revision: 3,
      generation: 1,
      deliveryState: "accepted",
      entryCount: 2,
      byteLength: 128,
      renderedContent: "# Project Memory\n- Use SQLite authority",
      frozenAt: "2026-06-01T10:00:00.000Z",
      lastDeliveredAt: "2026-06-01T10:01:00.000Z",
    },
    ...overrides,
  };
}

interface EnvironmentFixtureSpec {
  readonly target: ConnectionTarget;
  readonly state?: SupervisorConnectionState;
  readonly connected?: boolean;
  readonly client?: Partial<
    Record<
      string,
      (input: never) => Effect.Effect<unknown, unknown> | Stream.Stream<unknown, unknown>
    >
  >;
}

const makeHarness = Effect.fn("TestProjectMemory.makeHarness")(function* (
  specs: ReadonlyArray<EnvironmentFixtureSpec>,
) {
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  for (const spec of specs) {
    const state = yield* SubscriptionRef.make(spec.state ?? makeConnectionState());
    const session = yield* SubscriptionRef.make(
      spec.connected === false
        ? Option.none<RpcSession>()
        : Option.some({
            client: (spec.client ?? {}) as unknown as RpcSession["client"],
          } as RpcSession),
    );
    const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
    supervisors.set(
      spec.target.environmentId,
      EnvironmentSupervisor.of({
        target: spec.target,
        state,
        session,
        prepared,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      }),
    );
  }

  const envRegistry = EnvironmentRegistry.of({
    run: (environmentId, effect) => {
      const supervisor = supervisors.get(environmentId);
      if (supervisor === undefined) {
        return Effect.fail(new EnvironmentNotRegisteredError({ environmentId }));
      }
      return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
    },
    followStream: (environmentId, stream) => {
      const supervisor = supervisors.get(environmentId);
      if (supervisor === undefined) {
        return Stream.fail(new EnvironmentNotRegisteredError({ environmentId }));
      }
      return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
    },
  } as Pick<
    EnvironmentRegistry["Service"],
    "run" | "followStream"
  > as EnvironmentRegistry["Service"]);

  const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, envRegistry));
  const atoms = createProjectMemoryEnvironmentAtoms(runtime);
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make()),
    (r) => Effect.sync(() => r.dispose()),
  );

  for (const spec of specs) {
    registry.mount(sessions(spec.target.environmentId));
    registry.set(sessions(spec.target.environmentId), AsyncResult.initial());
  }

  const grantScopes = (
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) => {
    registry.set(sessions(environmentId), AsyncResult.success(authSessionWithScopes(scopes)));
  };

  return { atoms, registry, runtime, grantScopes };
});

const waitForQuerySettled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate: (result: AsyncResult.AsyncResult<A, E>) => boolean = (result) =>
    !result.waiting && (result._tag === "Success" || result._tag === "Failure"),
) =>
  Effect.gen(function* () {
    const settled = yield* Deferred.make<AsyncResult.AsyncResult<A, E>>();
    const check = (value: AsyncResult.AsyncResult<A, E>) => {
      if (predicate(value)) {
        Deferred.doneUnsafe(settled, Exit.succeed(value));
      }
    };
    const unsubscribe = registry.subscribe(atom, check, { immediate: true });
    return yield* Deferred.await(settled).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
  });

const LOCAL_TARGET = new PrimaryConnectionTarget({
  environmentId: LOCAL_ENV,
  label: "Local Mac",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
});

const REMOTE_TARGET = new BearerConnectionTarget({
  environmentId: REMOTE_ENV,
  label: "Remote Workstation",
  connectionId: "conn-remote-1",
});

const TUNNEL_TARGET = new RelayConnectionTarget({
  environmentId: TUNNEL_ENV,
  label: "T3 Connect Tunnel",
});

const OFFLINE_TARGET = new RelayConnectionTarget({
  environmentId: OFFLINE_ENV,
  label: "Offline Relay",
});

describe("projectMemory pure helpers", () => {
  it("normalizes list input by trimming search, clamping limits, and omitting empty keys", () => {
    const overlong = `  ${"a".repeat(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS + 20)}  `;
    expect(
      normalizeProjectMemoryListInput({
        projectId: PROJECT_A,
        search: "   ",
        limit: 999,
      }),
    ).toEqual({
      projectId: PROJECT_A,
      limit: PROJECT_MEMORY_MAX_PAGE_LIMIT,
    });

    expect(
      normalizeProjectMemoryListInput({
        projectId: PROJECT_A,
        status: "archived",
        category: "LESSONS",
        search: overlong,
        limit: 0,
      }),
    ).toEqual({
      projectId: PROJECT_A,
      status: "archived",
      category: "LESSONS",
      search: "a".repeat(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS),
      limit: 1,
    });
  });

  it("merges continuation pages with id deduplication (incoming wins) and server ordering", () => {
    const oldest = makeActiveEntry("e1", {
      updatedAt: "2026-06-01T08:00:00.000Z",
      revision: 1,
    });
    const middleOld = makeActiveEntry("e2", {
      title: "Old title",
      updatedAt: "2026-06-01T09:00:00.000Z",
      revision: 2,
    });
    const middleUpdated = makeActiveEntry("e2", {
      title: "Updated title",
      updatedAt: "2026-06-01T09:30:00.000Z",
      revision: 3,
    });
    const newest = makeActiveEntry("e3", {
      updatedAt: "2026-06-01T10:00:00.000Z",
      revision: 4,
    });

    const merged = mergeProjectMemoryEntriesPage([newest, middleOld], [middleUpdated, oldest]);
    expect(merged.map((entry) => [entry.id, entry.title])).toEqual([
      ["e3", "Decision e3"],
      ["e2", "Updated title"],
      ["e1", "Decision e1"],
    ]);
  });

  it("distinguishes source-isolated denials from mode denials for UI management gating", () => {
    expect(isProjectMemoryAccessIsolated({ decision: "blocked", reason: "guest_share" })).toBe(
      true,
    );
    expect(isProjectMemoryAccessIsolated({ decision: "blocked", reason: "external_webhook" })).toBe(
      true,
    );
    expect(isProjectMemoryAccessIsolated({ decision: "blocked", reason: "link_origin" })).toBe(
      true,
    );
    expect(isProjectMemoryAccessIsolated({ decision: "blocked", reason: "scratch_project" })).toBe(
      true,
    );
    expect(isProjectMemoryAccessIsolated({ decision: "blocked", reason: "mode_off" })).toBe(false);
    expect(isProjectMemoryAccessIsolated({ decision: "allowed", reason: null })).toBe(false);

    expect(canManageProjectMemory(false, { decision: "allowed", reason: null })).toBe(false);
    expect(canManageProjectMemory(true, { decision: "allowed", reason: null })).toBe(true);
    expect(canManageProjectMemory(true, { decision: "blocked", reason: "mode_off" })).toBe(true);
    expect(canManageProjectMemory(true, { decision: "blocked", reason: "mode_read_only" })).toBe(
      true,
    );
    expect(canManageProjectMemory(true, { decision: "blocked", reason: "guest_share" })).toBe(
      false,
    );
    expect(
      canManageProjectMemory(true, { decision: "blocked", reason: "remote_environment" }),
    ).toBe(false);
  });
});

describe("projectMemory client-runtime permissions & guarded RPC commands", () => {
  it.effect(
    "enforces permissionAtom and blocks unauthorized reads, mutations, mode switches, and managed exports before hitting transport",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.sync(() => {
                  calls.push(WS_METHODS.projectMemoryGetSummary);
                  return makeSummary();
                }),
              [WS_METHODS.projectMemoryListEntries]: () =>
                Effect.sync(() => {
                  calls.push(WS_METHODS.projectMemoryListEntries);
                  return makeListResult([makeActiveEntry("e1")]);
                }),
              [WS_METHODS.projectMemoryGetFrozenSnapshot]: () =>
                Effect.sync(() => {
                  calls.push(WS_METHODS.projectMemoryGetFrozenSnapshot);
                  return makeFrozenSnapshotResult();
                }),
              [WS_METHODS.projectMemorySetMode]: () =>
                Effect.sync(() => {
                  calls.push(WS_METHODS.projectMemorySetMode);
                  return {
                    projectId: PROJECT_A,
                    mode: "auto" as const,
                    modeOrigin: "project" as const,
                    explicitOff: false,
                  };
                }),
              [WS_METHODS.projectMemoryArchiveEntry]: () =>
                Effect.sync(() => {
                  calls.push(WS_METHODS.projectMemoryArchiveEntry);
                  return { entry: makeArchivedEntry("e1"), revision: 2, generation: 1 };
                }),
              [WS_METHODS.projectMemoryExportMarkdown]: (input: { writeManagedFile?: boolean }) =>
                Effect.sync((): ProjectMemoryExportMarkdownResult => {
                  calls.push(
                    `${WS_METHODS.projectMemoryExportMarkdown}:${Boolean(input.writeManagedFile)}`,
                  );
                  return {
                    projectId: PROJECT_A,
                    revision: 2,
                    generation: 1,
                    managedFileName: "project-memory.md",
                    managedRelativePath: input.writeManagedFile
                      ? ".t3/exports/project-memory.md"
                      : null,
                    markdown: "# Memory",
                    byteLength: 8,
                    entryCount: 1,
                    canonicalKeyHint: null,
                    exportedAt: "2026-06-01T12:00:00.000Z",
                  };
                }),
            },
          },
          { target: REMOTE_TARGET },
        ]);

        // Zero eager traffic before explicit reads or commands.
        expect(calls).toEqual([]);
        expect(registry.get(atoms.permissions.canRead(null))).toBe(false);
        expect(registry.get(atoms.permissions.canRead(LOCAL_ENV))).toBe(false);
        expect(registry.get(atoms.permissions.canSetMode(LOCAL_ENV))).toBe(false);
        expect(registry.get(atoms.permissions.canMutate(LOCAL_ENV))).toBe(false);
        expect(registry.get(atoms.permissions.canExportPreview(LOCAL_ENV, PROJECT_A))).toBe(false);
        expect(registry.get(atoms.permissions.canExportManagedFile(LOCAL_ENV, PROJECT_A))).toBe(
          false,
        );

        // Read-only grant allows read commands & preview export, but denies managed export, setMode, and mutations.
        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope]);
        grantScopes(REMOTE_ENV, []);
        expect(registry.get(atoms.permissions.canRead(LOCAL_ENV))).toBe(true);
        expect(registry.get(atoms.permissions.canRead(REMOTE_ENV))).toBe(false);
        expect(registry.get(atoms.permissions.canExportPreview(LOCAL_ENV, PROJECT_A))).toBe(true);
        expect(registry.get(atoms.permissions.canExportManagedFile(LOCAL_ENV, PROJECT_A))).toBe(
          false,
        );
        expect(registry.get(atoms.permissions.canSetMode(LOCAL_ENV))).toBe(false);
        expect(registry.get(atoms.permissions.canMutate(LOCAL_ENV))).toBe(false);

        const previewExport = yield* atoms.exportMarkdown.run(registry, {
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, writeManagedFile: false },
        });
        expect(previewExport.managedRelativePath).toBeNull();

        const deniedManagedExport = yield* Effect.exit(
          atoms.exportMarkdown.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, writeManagedFile: true },
          }),
        );
        expect(deniedManagedExport._tag).toBe("Failure");
        if (deniedManagedExport._tag === "Failure") {
          expect(Cause.squash(deniedManagedExport.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthOrchestrationOperateScope,
          });
        }

        const deniedSetMode = yield* Effect.exit(
          atoms.setMode.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, mode: "auto" },
          }),
        );
        expect(deniedSetMode._tag).toBe("Failure");
        if (deniedSetMode._tag === "Failure") {
          expect(Cause.squash(deniedSetMode.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthSettingsWriteScope,
          });
        }

        const deniedArchive = yield* Effect.exit(
          atoms.archiveEntry.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, entryId: ProjectMemoryEntryId.make("e1") },
          }),
        );
        expect(deniedArchive._tag).toBe("Failure");
        if (deniedArchive._tag === "Failure") {
          expect(Cause.squash(deniedArchive.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthOrchestrationOperateScope,
          });
        }

        // Only the authorized preview export reached the RPC transport.
        expect(calls).toEqual([`${WS_METHODS.projectMemoryExportMarkdown}:false`]);

        // Granting operate + settings scopes unlocks managed file export, archive, and setMode.
        grantScopes(LOCAL_ENV, [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthSettingsWriteScope,
        ]);
        expect(registry.get(atoms.permissions.canExportManagedFile(LOCAL_ENV, PROJECT_A))).toBe(
          true,
        );
        expect(registry.get(atoms.permissions.canSetMode(LOCAL_ENV))).toBe(true);
        expect(registry.get(atoms.permissions.canMutate(LOCAL_ENV))).toBe(true);

        const managedExport = yield* atoms.exportMarkdown.run(registry, {
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, writeManagedFile: true },
        });
        expect(managedExport.managedRelativePath).toBe(".t3/exports/project-memory.md");

        const setModeResult = yield* atoms.setMode.run(registry, {
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, mode: "auto" },
        });
        expect(setModeResult.mode).toBe("auto");

        const archiveResult = yield* atoms.archiveEntry.run(registry, {
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, entryId: ProjectMemoryEntryId.make("e1") },
        });
        expect(archiveResult.entry.status).toBe("archived");
        expect(calls).toEqual([
          `${WS_METHODS.projectMemoryExportMarkdown}:false`,
          `${WS_METHODS.projectMemoryExportMarkdown}:true`,
          WS_METHODS.projectMemorySetMode,
          WS_METHODS.projectMemoryArchiveEntry,
        ]);
      }),
  );

  it.effect(
    "re-evaluates mounted read queries when read scope is granted and denies again when revoked",
    () =>
      Effect.gen(function* () {
        let summaryCalls = 0;
        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.sync(() => {
                  summaryCalls += 1;
                  return makeSummary({ revision: summaryCalls });
                }),
            },
          },
        ]);

        const summaryAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A },
        });
        const unmount = registry.mount(summaryAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmount));

        grantScopes(LOCAL_ENV, []);
        const denied = yield* waitForQuerySettled(
          registry,
          summaryAtom,
          (result) => !result.waiting && result._tag === "Failure",
        );
        expect(denied._tag).toBe("Failure");
        if (denied._tag === "Failure") {
          expect(Cause.squash(denied.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthOrchestrationReadScope,
          });
        }
        expect(summaryCalls).toBe(0);

        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope]);
        const allowed = yield* waitForQuerySettled(
          registry,
          summaryAtom,
          (result) => !result.waiting && result._tag === "Success",
        );
        expect(allowed._tag).toBe("Success");
        if (allowed._tag === "Success") {
          expect(allowed.value.revision).toBe(1);
        }
        expect(summaryCalls).toBe(1);

        grantScopes(LOCAL_ENV, []);
        const revoked = yield* waitForQuerySettled(
          registry,
          summaryAtom,
          (result) => !result.waiting && result._tag === "Failure",
        );
        expect(revoked._tag).toBe("Failure");
        expect(summaryCalls).toBe(1);
      }),
  );
});

describe("projectMemory pagination, invalidation, and mutation lifecycle", () => {
  it.effect(
    "paginates entries on demand, merges continuation pages, and invalidates stale pages when mutations commit",
    () =>
      Effect.gen(function* () {
        const receivedListInputs: ProjectMemoryListEntriesInput[] = [];
        let revision = 1;
        let generation = 1;
        let activeEntries: ProjectMemoryActiveEntry[] = [
          makeActiveEntry("e3", {
            updatedAt: "2026-06-01T10:03:00.000Z",
            revision: 3,
          }),
          makeActiveEntry("e2", {
            updatedAt: "2026-06-01T10:02:00.000Z",
            revision: 2,
          }),
          makeActiveEntry("e1", {
            updatedAt: "2026-06-01T10:01:00.000Z",
            revision: 1,
          }),
        ];
        let projectBSummaryCalls = 0;

        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: (input: { projectId: ProjectId }) =>
                Effect.sync(() => {
                  if (input.projectId === PROJECT_B) {
                    projectBSummaryCalls += 1;
                    return makeSummary({ projectId: PROJECT_B, revision: 1 });
                  }
                  return makeSummary({
                    projectId: PROJECT_A,
                    revision,
                    generation,
                    activeCount: activeEntries.length,
                  });
                }),
              [WS_METHODS.projectMemoryListEntries]: (input: ProjectMemoryListEntriesInput) =>
                Effect.sync(() => {
                  receivedListInputs.push(input);
                  const limit = input.limit ?? 2;
                  const start = input.cursor === "page-2" ? 2 : 0;
                  const slice = activeEntries.slice(start, start + limit);
                  const nextCursor = start + slice.length < activeEntries.length ? "page-2" : null;
                  return makeListResult(slice, {
                    revision,
                    generation,
                    nextCursor,
                    totalCount: activeEntries.length,
                    activeCount: activeEntries.length,
                  });
                }),
              [WS_METHODS.projectMemoryArchiveEntry]: (input: { entryId: ProjectMemoryEntryId }) =>
                Effect.sync(() => {
                  revision += 1;
                  const target = activeEntries.find((entry) => entry.id === input.entryId);
                  activeEntries = activeEntries.filter((entry) => entry.id !== input.entryId);
                  return {
                    entry: makeArchivedEntry(target?.id ?? input.entryId, { revision }),
                    revision,
                    generation,
                  };
                }),
              [WS_METHODS.projectMemoryRestoreEntry]: (input: { entryId: ProjectMemoryEntryId }) =>
                Effect.sync(() => {
                  revision += 1;
                  const restored = makeActiveEntry(input.entryId, {
                    updatedAt: "2026-06-01T10:04:00.000Z",
                    revision,
                  });
                  activeEntries = [restored, ...activeEntries];
                  return { entry: restored, revision, generation };
                }),
              [WS_METHODS.projectMemoryClear]: () =>
                Effect.sync(() => {
                  const clearedCount = activeEntries.length;
                  revision += 1;
                  generation += 1;
                  activeEntries = [];
                  return { projectId: PROJECT_A, clearedCount, revision, generation };
                }),
              [WS_METHODS.projectMemoryRestoreCleared]: () =>
                Effect.sync(() => {
                  revision += 1;
                  generation += 1;
                  activeEntries = [
                    makeActiveEntry("e3", {
                      updatedAt: "2026-06-01T10:03:00.000Z",
                      revision,
                      generation,
                    }),
                  ];
                  return { projectId: PROJECT_A, restoredCount: 1, revision, generation };
                }),
              [WS_METHODS.projectMemoryPurge]: () =>
                Effect.sync(() => {
                  revision += 1;
                  generation += 1;
                  activeEntries = [];
                  return {
                    projectId: PROJECT_A,
                    purgedActiveCount: 1,
                    purgedArchivedCount: 2,
                    revision,
                    generation,
                  };
                }),
              [WS_METHODS.projectMemoryImportMarkdown]: () =>
                Effect.sync((): ProjectMemoryImportMarkdownResult => {
                  revision += 1;
                  activeEntries = [
                    makeActiveEntry("imported-1", {
                      updatedAt: "2026-06-01T10:05:00.000Z",
                      revision,
                      generation,
                    }),
                  ];
                  return {
                    projectId: PROJECT_A,
                    revision,
                    generation,
                    addedCount: 1,
                    archivedCount: 0,
                    skippedCount: 0,
                    warnings: [],
                  };
                }),
            },
          },
        ]);

        grantScopes(LOCAL_ENV, [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthSettingsWriteScope,
        ]);

        const firstPageAtom = atoms.entriesPage({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, status: "active", limit: 2, search: "  " },
        });
        const summaryAAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A },
        });
        const summaryBAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_B },
        });
        const pager = createProjectMemoryPager(firstPageAtom);

        const unmountFirst = registry.mount(firstPageAtom);
        const unmountPager = registry.mount(pager.view);
        const unmountSummaryA = registry.mount(summaryAAtom);
        const unmountSummaryB = registry.mount(summaryBAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountPager();
            unmountFirst();
            unmountSummaryA();
            unmountSummaryB();
          }),
        );

        yield* waitForQuerySettled(
          registry,
          firstPageAtom,
          (result) => !result.waiting && result._tag === "Success",
        );
        yield* waitForQuerySettled(
          registry,
          summaryBAtom,
          (result) => !result.waiting && result._tag === "Success",
        );
        expect(projectBSummaryCalls).toBe(1);

        // First page loaded with normalized input (empty search omitted).
        expect(receivedListInputs[0]).toEqual({
          projectId: PROJECT_A,
          status: "active",
          limit: 2,
        });
        expect(registry.get(pager.view).entries.map((entry) => entry.id)).toEqual(["e3", "e2"]);
        expect(registry.get(pager.view).hasMore).toBe(true);
        expect(registry.get(pager.view).canLoadMore).toBe(true);

        // Load second page via runAtomCommand + createEnvironmentRpcCommand (`listEntries`).
        yield* Effect.promise(() =>
          pager.loadMore(registry, (cursor) =>
            runAtomCommand(registry, atoms.listEntries, {
              environmentId: LOCAL_ENV,
              input: { projectId: PROJECT_A, status: "active", limit: 2, cursor },
            }),
          ),
        );
        expect(registry.get(pager.view).entries.map((entry) => entry.id)).toEqual([
          "e3",
          "e2",
          "e1",
        ]);
        expect(registry.get(pager.view).hasMore).toBe(false);
        expect(registry.get(pager.view).canLoadMore).toBe(false);

        // Archiving e3 commits revision 2, auto-refreshes project A queries, drops stale continuation pages, and leaves project B untouched.
        const archiveRes = yield* atoms.archiveEntry.run(registry, {
          environmentId: LOCAL_ENV,
          input: {
            projectId: PROJECT_A,
            entryId: ProjectMemoryEntryId.make("e3"),
            expectedRevision: 1,
          },
        });
        expect(archiveRes.revision).toBe(2);
        yield* waitForQuerySettled(
          registry,
          firstPageAtom,
          (result) => !result.waiting && result._tag === "Success" && result.value.revision === 2,
        );
        expect(registry.get(pager.view).revision).toBe(2);
        expect(registry.get(pager.view).entries.map((entry) => entry.id)).toEqual(["e2", "e1"]);
        expect(projectBSummaryCalls).toBe(1);

        // Restore entry, recoverable clear, restoreCleared, purge, and importMarkdown all advance & refresh cleanly.
        expect(
          (yield* atoms.restoreEntry.run(registry, {
            environmentId: LOCAL_ENV,
            input: {
              projectId: PROJECT_A,
              entryId: ProjectMemoryEntryId.make("e3"),
              expectedRevision: 2,
            },
          })).revision,
        ).toBe(3);
        expect(
          (yield* atoms.clear.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, expectedRevision: 3 },
          })).clearedCount,
        ).toBe(3);
        expect(
          (yield* atoms.restoreCleared.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, generation: 2, expectedRevision: 4 },
          })).restoredCount,
        ).toBe(1);
        expect(
          (yield* atoms.purge.run(registry, {
            environmentId: LOCAL_ENV,
            input: {
              projectId: PROJECT_A,
              confirmProjectId: PROJECT_A,
              expectedRevision: 5,
            },
          })).purgedArchivedCount,
        ).toBe(2);
        expect(
          (yield* atoms.importMarkdown.run(registry, {
            environmentId: LOCAL_ENV,
            input: {
              projectId: PROJECT_A,
              expectedRevision: 6,
              markdown: "## DECISIONS\n- Imported rule",
              strategy: "merge",
            },
          })).addedCount,
        ).toBe(1);

        const latestFirstPage = yield* waitForQuerySettled(
          registry,
          firstPageAtom,
          (result) => !result.waiting && result._tag === "Success" && result.value.revision === 7,
        );
        expect(latestFirstPage._tag).toBe("Success");
        expect(registry.get(pager.view).entries.map((entry) => entry.id)).toEqual(["imported-1"]);
      }),
  );

  it.effect(
    "serializes concurrent mutations for the same project and discards in-flight loadMore after reset",
    () =>
      Effect.gen(function* () {
        const order: string[] = [];
        const firstGate = yield* Deferred.make<void>();
        const firstStarted = yield* Deferred.make<void>();
        const page2Gate = yield* Deferred.make<void>();
        const page2Started = yield* Deferred.make<void>();

        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryArchiveEntry]: () =>
                Effect.gen(function* () {
                  order.push("archive:start");
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(firstGate);
                  order.push("archive:end");
                  return { entry: makeArchivedEntry("e1"), revision: 2, generation: 1 };
                }),
              [WS_METHODS.projectMemoryClear]: () =>
                Effect.sync(() => {
                  order.push("clear:run");
                  return { projectId: PROJECT_A, clearedCount: 1, revision: 3, generation: 2 };
                }),
              [WS_METHODS.projectMemoryListEntries]: (input: ProjectMemoryListEntriesInput) =>
                input.cursor === "c2"
                  ? Effect.gen(function* () {
                      yield* Deferred.succeed(page2Started, undefined);
                      yield* Deferred.await(page2Gate);
                      return makeListResult([makeActiveEntry("stale-page-2")], {
                        revision: 1,
                        nextCursor: null,
                      });
                    })
                  : Effect.succeed(
                      makeListResult([makeActiveEntry("page-1")], {
                        revision: 1,
                        nextCursor: "c2",
                      }),
                    ),
            },
          },
        ]);

        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);

        // Two mutations on the same project run serially rather than interleaving.
        const archiveFiber = yield* Effect.forkChild(
          atoms.archiveEntry.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A, entryId: ProjectMemoryEntryId.make("e1") },
          }),
        );
        yield* Deferred.await(firstStarted);
        const clearFiber = yield* Effect.forkChild(
          atoms.clear.run(registry, {
            environmentId: LOCAL_ENV,
            input: { projectId: PROJECT_A },
          }),
        );
        yield* Deferred.succeed(firstGate, undefined);
        yield* Fiber.join(archiveFiber);
        yield* Fiber.join(clearFiber);
        expect(order).toEqual(["archive:start", "archive:end", "clear:run"]);

        // An in-flight loadMore whose pager was reset does not contaminate state when it resolves.
        const firstPageAtom = atoms.entriesPage({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A },
        });
        const pager = createProjectMemoryPager(firstPageAtom);
        const unmountFirst = registry.mount(firstPageAtom);
        const unmountPager = registry.mount(pager.view);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountPager();
            unmountFirst();
          }),
        );
        yield* waitForQuerySettled(
          registry,
          firstPageAtom,
          (result) => !result.waiting && result._tag === "Success",
        );

        const loadMoreFiber = yield* Effect.forkChild(
          Effect.promise(() =>
            pager.loadMore(registry, (cursor) =>
              runAtomCommand(registry, atoms.listEntries, {
                environmentId: LOCAL_ENV,
                input: { projectId: PROJECT_A, cursor },
              }),
            ),
          ),
        );
        yield* Deferred.await(page2Started);
        pager.reset(registry);
        yield* Deferred.succeed(page2Gate, undefined);
        yield* Fiber.join(loadMoreFiber);

        expect(registry.get(pager.view).entries.map((entry) => entry.id)).toEqual(["page-1"]);
        expect(registry.get(pager.view).isLoadingMore).toBe(false);
      }),
  );
});

describe("projectMemory multi-connection compatibility & frozen snapshots", () => {
  it.effect(
    "transparently reads summaries and frozen snapshots across local, remote bearer, and T3 Connect tunnel environments while failing cleanly when offline",
    () =>
      Effect.gen(function* () {
        const snapshotRequests = yield* Queue.unbounded<EnvironmentId>();
        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.succeed(makeSummary({ revision: 10 })),
              [WS_METHODS.projectMemoryGetFrozenSnapshot]: () =>
                Queue.offer(snapshotRequests, LOCAL_ENV).pipe(
                  Effect.as(makeFrozenSnapshotResult()),
                ),
            },
          },
          {
            target: REMOTE_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.succeed(makeSummary({ revision: 20 })),
              [WS_METHODS.projectMemoryGetFrozenSnapshot]: () =>
                Queue.offer(snapshotRequests, REMOTE_ENV).pipe(
                  Effect.as(
                    makeFrozenSnapshotResult({
                      access: { decision: "blocked", reason: "guest_share" },
                      snapshot: null,
                    }),
                  ),
                ),
            },
          },
          {
            target: TUNNEL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.succeed(makeSummary({ revision: 30 })),
              [WS_METHODS.projectMemoryGetFrozenSnapshot]: () =>
                Queue.offer(snapshotRequests, TUNNEL_ENV).pipe(
                  Effect.as(
                    makeFrozenSnapshotResult({
                      snapshot: {
                        ...makeFrozenSnapshotResult().snapshot!,
                        environmentId: TUNNEL_ENV,
                        revision: 30,
                      },
                    }),
                  ),
                ),
            },
          },
          {
            target: OFFLINE_TARGET,
            connected: false,
            state: makeConnectionState({ phase: "offline", network: "offline" }),
          },
        ]);

        for (const envId of [LOCAL_ENV, REMOTE_ENV, TUNNEL_ENV, OFFLINE_ENV]) {
          grantScopes(envId, [AuthOrchestrationReadScope]);
        }

        const localSummary = yield* atoms.getSummary.run(registry, {
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A },
        });
        const remoteSummary = yield* atoms.getSummary.run(registry, {
          environmentId: REMOTE_ENV,
          input: { projectId: PROJECT_A },
        });
        const tunnelSummary = yield* atoms.getSummary.run(registry, {
          environmentId: TUNNEL_ENV,
          input: { projectId: PROJECT_A },
        });
        const offlineSummary = yield* Effect.exit(
          atoms.getSummary.run(registry, {
            environmentId: OFFLINE_ENV,
            input: { projectId: PROJECT_A },
          }),
        );

        expect(localSummary.revision).toBe(10);
        expect(remoteSummary.revision).toBe(20);
        expect(tunnelSummary.revision).toBe(30);
        expect(offlineSummary._tag).toBe("Failure");
        if (offlineSummary._tag === "Failure") {
          expect(Cause.squash(offlineSummary.cause)).toMatchObject({
            _tag: "EnvironmentRpcUnavailableError",
            environmentId: OFFLINE_ENV,
          });
        }

        // Reactive frozenSnapshot query works across local, remote (isolated guest), and tunnel.
        const localSnapAtom = atoms.frozenSnapshot({
          environmentId: LOCAL_ENV,
          input: {
            projectId: PROJECT_A,
            threadId: THREAD_1,
            providerInstanceId: PROVIDER_INSTANCE,
          },
        });
        const remoteSnapAtom = atoms.frozenSnapshot({
          environmentId: REMOTE_ENV,
          input: { projectId: PROJECT_A, threadId: THREAD_1 },
        });
        const tunnelSnapAtom = atoms.frozenSnapshot({
          environmentId: TUNNEL_ENV,
          input: { projectId: PROJECT_A, threadId: THREAD_1 },
        });

        const [localSnap, remoteSnap, tunnelSnap] = yield* Effect.all([
          waitForQuerySettled(registry, localSnapAtom),
          waitForQuerySettled(registry, remoteSnapAtom),
          waitForQuerySettled(registry, tunnelSnapAtom),
        ]);

        expect(localSnap._tag).toBe("Success");
        if (localSnap._tag === "Success") {
          expect(localSnap.value.snapshot?.deliveryState).toBe("accepted");
        }
        expect(remoteSnap._tag).toBe("Success");
        if (remoteSnap._tag === "Success") {
          expect(remoteSnap.value.snapshot).toBeNull();
          expect(isProjectMemoryAccessIsolated(remoteSnap.value.access)).toBe(true);
        }
        expect(tunnelSnap._tag).toBe("Success");
        if (tunnelSnap._tag === "Success") {
          expect(tunnelSnap.value.snapshot?.environmentId).toBe(TUNNEL_ENV);
          expect(tunnelSnap.value.snapshot?.revision).toBe(30);
        }

        const seenEnvs = [
          yield* Queue.take(snapshotRequests),
          yield* Queue.take(snapshotRequests),
          yield* Queue.take(snapshotRequests),
        ];
        expect(new Set(seenEnvs)).toEqual(new Set([LOCAL_ENV, REMOTE_ENV, TUNNEL_ENV]));
      }),
  );
});

describe("projectMemory live event subscription & legacy server fallback", () => {
  it.effect(
    "auto-invalidates mounted queries on capture_applied / revision_changed and tracks thread live state",
    () =>
      Effect.gen(function* () {
        let summaryRevision = 1;
        let activeCount = 3;
        const eventQueue = yield* Queue.unbounded<ProjectMemoryEvent>();
        const runId = RunId.make("run-live-1");

        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.sync(() =>
                  makeSummary({
                    revision: summaryRevision,
                    activeCount,
                  }),
                ),
              [WS_METHODS.projectMemorySubscribeEvents]: () => Stream.fromQueue(eventQueue),
            },
          },
        ]);

        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope]);

        const summaryAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, threadId: THREAD_1 },
        });
        const liveAtom = atoms.threadLiveState(LOCAL_ENV, THREAD_1);

        const initial = yield* waitForQuerySettled(registry, summaryAtom);
        expect(initial._tag).toBe("Success");
        if (initial._tag === "Success") {
          expect(initial.value.revision).toBe(1);
          expect(initial.value.activeCount).toBe(3);
        }

        // Keep the summary query mounted while live events arrive.
        const unmount = registry.mount(summaryAtom);
        try {
          yield* Queue.offer(eventQueue, {
            type: "snapshot_delivered",
            projectId: PROJECT_A,
            threadId: THREAD_1,
            runId,
            revision: 1,
            entryCount: 3,
            entries: [
              {
                id: ProjectMemoryEntryId.make("pm_1"),
                category: "DECISIONS",
                title: "Use PubSub",
              },
            ],
            deliveredAt: "2026-01-01T00:00:00.000Z",
          });
          yield* Queue.offer(eventQueue, {
            type: "capture_started",
            projectId: PROJECT_A,
            threadId: THREAD_1,
            runId,
            startedAt: "2026-01-01T00:00:01.000Z",
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(registry.get(liveAtom).recordingRunId).toBe(runId);
          expect(registry.get(liveAtom).deliveredByRunId.get(runId)?.entryCount).toBe(3);

          // Advance server state and emit capture_applied -> summary must auto-refresh to v2 · 5.
          summaryRevision = 2;
          activeCount = 5;
          yield* Queue.offer(eventQueue, {
            type: "capture_applied",
            projectId: PROJECT_A,
            threadId: THREAD_1,
            runId,
            revision: 2,
            generation: 1,
            activeCount: 5,
            addedCount: 2,
            entries: [
              {
                id: ProjectMemoryEntryId.make("pm_2"),
                category: "DECISIONS",
                title: "Auto refresh summary",
              },
              {
                id: ProjectMemoryEntryId.make("pm_3"),
                category: "LESSONS",
                title: "Silent downgrade on legacy server",
              },
            ],
            categoryCounts: { DECISIONS: 1, LESSONS: 1, INDEX: 0 },
            appliedAt: "2026-01-01T00:00:02.000Z",
          });

          const refreshed = yield* waitForQuerySettled(
            registry,
            summaryAtom,
            (result) => result._tag === "Success" && !result.waiting && result.value.revision === 2,
          );
          expect(refreshed._tag).toBe("Success");
          if (refreshed._tag === "Success") {
            expect(refreshed.value.activeCount).toBe(5);
          }
          expect(registry.get(liveAtom).recordingRunId).toBeNull();
          expect(registry.get(liveAtom).lastApplied?.addedCount).toBe(2);
          expect(registry.get(liveAtom).lastApplied?.seq).toBe(1);

          // capture_finished clears recordingRunId so the capsule can never hang.
          const run2 = RunId.make("run-live-2");
          yield* Queue.offer(eventQueue, {
            type: "capture_started",
            projectId: PROJECT_A,
            threadId: THREAD_1,
            runId: run2,
            startedAt: "2026-01-01T00:00:03.000Z",
          });
          yield* Queue.offer(eventQueue, {
            type: "capture_finished",
            projectId: PROJECT_A,
            threadId: THREAD_1,
            runId: run2,
            outcome: "skipped",
            finishedAt: "2026-01-01T00:00:04.000Z",
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(registry.get(liveAtom).recordingRunId).toBeNull();
        } finally {
          unmount();
        }
      }),
  );

  it.effect(
    "silently downgrades without retry loops when an older server lacks projectMemory.subscribeEvents",
    () =>
      Effect.gen(function* () {
        let subscribeCalls = 0;
        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () => Effect.succeed(makeSummary()),
              [WS_METHODS.projectMemorySubscribeEvents]: () => {
                subscribeCalls += 1;
                return Stream.fail(new Error("Unknown request tag: projectMemory.subscribeEvents"));
              },
            },
          },
        ]);

        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope]);

        const summaryAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A, threadId: THREAD_1 },
        });
        const settled = yield* waitForQuerySettled(registry, summaryAtom);
        expect(settled._tag).toBe("Success");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(subscribeCalls).toBe(1);
      }),
  );
});

describe("projectMemory capture notice", () => {
  const T = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const finish = (
    outcome: ProjectMemoryCaptureFinishedOutcome,
    at: string,
    reason?: ProjectMemoryCaptureStateReason,
  ): ProjectMemoryCaptureFinishedEvent => ({
    type: "capture_finished",
    projectId: PROJECT_A,
    threadId: THREAD_1,
    runId: RunId.make(`run:${at}`),
    outcome,
    finishedAt: at,
    ...(reason === undefined ? {} : { reason }),
  });
  const applied = (at: string): ProjectMemoryCaptureAppliedEvent => ({
    type: "capture_applied",
    projectId: PROJECT_A,
    threadId: THREAD_1,
    runId: RunId.make(`run:${at}`),
    revision: 2,
    generation: 1,
    activeCount: 1,
    addedCount: 1,
    entries: [],
    categoryCounts: { DECISIONS: 0, LESSONS: 1, INDEX: 0 },
    appliedAt: at,
  });
  const warning = (reason: ProjectMemoryCaptureStateReason, at: string, outcome = "failed") =>
    ({ outcome, reason, at }) as ProjectMemoryLastCaptureState;

  const heard = (
    session: number,
    event: ProjectMemoryCaptureFinishedEvent | ProjectMemoryCaptureAppliedEvent,
  ) => reduceProjectMemoryCaptureEvent(null, event, session);
  const timeout = (at = T(5)) =>
    heard(1, finish("failed", at, "timeout")) as ProjectMemoryCaptureLiveState;
  const clearedAt = (at: string) => ({ lastCaptureClearedAt: at });

  it("folds capture events: a retry is not a failure, a late event of an older run changes nothing", () => {
    const first = timeout();
    expect(first).toEqual({
      session: 1,
      runId: RunId.make(`run:${T(5)}`),
      state: { outcome: "failed", reason: "timeout", at: T(5) },
      at: T(5),
    });

    for (const outcome of ["retrying", "reverted", "generation_conflict"] as const) {
      expect(reduceProjectMemoryCaptureEvent(first, finish(outcome, T(6), "timeout"), 1)).toBe(
        first,
      );
    }
    // An earlier run finishing late must not clear or replace what a later run said.
    expect(reduceProjectMemoryCaptureEvent(first, finish("skipped", T(1)), 1)).toBe(first);
    expect(reduceProjectMemoryCaptureEvent(first, applied(T(2)), 1)).toBe(first);
    // A server that predates reasons says nothing worth showing.
    expect(reduceProjectMemoryCaptureEvent(first, finish("failed", T(7)), 1)).toBe(first);

    const cleared = reduceProjectMemoryCaptureEvent(first, applied(T(9)), 1);
    expect(cleared).toEqual({
      session: 1,
      runId: RunId.make(`run:${T(9)}`),
      state: null,
      at: T(9),
    });
    expect(
      reduceProjectMemoryCaptureEvent(cleared, finish("deduplicated", T(10)), 1)?.state,
    ).toBeNull();
    const cancelled = reduceProjectMemoryCaptureEvent(
      cleared,
      finish("cancelled", T(11), "unauthorized_route"),
      1,
    );
    expect(cancelled?.state).toEqual({
      outcome: "cancelled",
      reason: "unauthorized_route",
      at: T(11),
    });

    // What an earlier session heard counts for nothing, whatever its timestamps: the new
    // session's first event is taken as it comes, even one older than what was heard before.
    const reconnected = reduceProjectMemoryCaptureEvent(first, finish("failed", T(1), "failed"), 2);
    expect(reconnected).toEqual({
      session: 2,
      runId: RunId.make(`run:${T(1)}`),
      state: { outcome: "failed", reason: "failed", at: T(1) },
      at: T(1),
    });
    expect(reduceProjectMemoryCaptureEvent(first, finish("retrying", T(6)), 2)).toBeNull();
    // A skip heard first says nothing at all: only the summary says whether it cleared anything.
    expect(reduceProjectMemoryCaptureEvent(first, finish("skipped", T(6)), 2)).toBeNull();
    expect(
      reduceProjectMemoryCaptureEvent(first, finish("failed", T(3), "failed"), 2)?.state,
    ).toEqual({
      outcome: "failed",
      reason: "failed",
      at: T(3),
    });
  });

  it("delivers the same terminal event once, however many subscriptions bring it", () => {
    // A project-wide and a thread-wide subscription both carry a capture's ending.
    for (const event of [finish("failed", T(5), "timeout"), applied(T(5))]) {
      const once = heard(3, event);
      expect(reduceProjectMemoryCaptureEvent(once, event, 3)).toBe(once);
    }
    // A like event for another run, or another time, is a new state.
    const once = timeout();
    expect(reduceProjectMemoryCaptureEvent(once, finish("failed", T(6), "timeout"), 1)).not.toBe(
      once,
    );
    expect(reduceProjectMemoryCaptureEvent(once, finish("failed", T(5), "failed"), 1)).not.toBe(
      once,
    );
    expect(reduceProjectMemoryCaptureEvent(once, finish("failed", T(5), "timeout"), 1)).toBe(once);
  });

  it("keeps a warning through a skip, and clears it only for a capture that applied", () => {
    const warned = timeout();
    // However late, and however often delivered, a skip leaves what was heard as it was.
    for (const outcome of ["skipped", "deduplicated"] as const) {
      expect(reduceProjectMemoryCaptureEvent(warned, finish(outcome, T(6)), 1)).toBe(warned);
      expect(reduceProjectMemoryCaptureEvent(warned, finish(outcome, T(6)), 1)).toBe(warned);
    }
    // With nothing heard, a skip is nothing to show ahead of the summary.
    expect(reduceProjectMemoryCaptureEvent(null, finish("skipped", T(6)), 1)).toBeNull();
    // The skip heard after a warning leaves the summary to say whether it cleared anything.
    expect(
      resolveProjectMemoryCaptureNotice(warned, 1, { lastCapture: warning("timeout", T(5)) }),
    ).toEqual(warning("timeout", T(5)));
    expect(resolveProjectMemoryCaptureNotice(warned, 1, { lastCaptureClearedAt: T(9) })).toBeNull();
    expect(resolveProjectMemoryCaptureNotice(warned, 1, {})).toEqual(warning("timeout", T(5)));
    const cleared = reduceProjectMemoryCaptureEvent(warned, applied(T(7)), 1);
    expect(cleared?.state).toBeNull();
  });

  it("shows what an event heard first, and what the server recorded, whichever knows more", () => {
    expect(resolveProjectMemoryCaptureNotice(null, 1, null)).toBeNull();
    expect(resolveProjectMemoryCaptureNotice(timeout(), 1, null)).toEqual(timeout().state);
    expect(
      resolveProjectMemoryCaptureNotice(null, 1, {
        lastCapture: warning("blocked", T(5), "cancelled"),
      }),
    ).toEqual(warning("blocked", T(5), "cancelled"));
    // A summary that knows nothing yet, or only older captures, is behind the event.
    expect(resolveProjectMemoryCaptureNotice(timeout(), 1, {})).toEqual(timeout().state);
    expect(
      resolveProjectMemoryCaptureNotice(timeout(), 1, { lastCapture: warning("failed", T(4)) }),
    ).toEqual(timeout().state);
    // Once the summary records that capture or a later one, the event yields to it.
    expect(
      resolveProjectMemoryCaptureNotice(timeout(), 1, {
        lastCapture: warning("blocked", T(8), "cancelled"),
      }),
    ).toEqual(warning("blocked", T(8), "cancelled"));

    // A good ending the client never heard about still clears its warning, from the moment
    // the summary says that capture ended. An earlier healthy capture does not clear it, nor
    // one that ended at the same moment: only a strictly later one clears, as on the server.
    expect(resolveProjectMemoryCaptureNotice(timeout(), 1, clearedAt(T(9)))).toBeNull();
    expect(
      resolveProjectMemoryCaptureNotice(timeout(), 1, {
        ...clearedAt(T(9)),
        lastCapture: undefined,
      }),
    ).toBeNull();
    expect(resolveProjectMemoryCaptureNotice(timeout(), 1, clearedAt(T(5)))).toEqual(
      timeout().state,
    );
    expect(resolveProjectMemoryCaptureNotice(timeout(), 1, clearedAt(T(4)))).toEqual(
      timeout().state,
    );
    // What was cleared is still cleared, whatever the summary says about earlier captures.
    const cleared = heard(1, applied(T(5)));
    expect(
      resolveProjectMemoryCaptureNotice(cleared, 1, { lastCapture: warning("failed", T(4)) }),
    ).toBeNull();
    expect(resolveProjectMemoryCaptureNotice(cleared, 1, clearedAt(T(9)))).toBeNull();
    // Without a summary, a warning with a time is labelled, and the grant guidance is
    // given only where the configured target is an HTTP generator nobody has allowed.
    // A warning with no target to inspect, as on a thread row of a project without a generator.
    expect(
      projectMemoryCaptureNoticeLabel(timeout().state as ProjectMemoryLastCaptureState, null),
    ).toBe(PROJECT_MEMORY_CAPTURE_REASON_LABELS.timeout);
    // An event heard before a reconnect may predate a reconnect the summary has caught up with.
    expect(
      resolveProjectMemoryCaptureNotice(timeout(), 2, { lastCapture: warning("timeout", T(5)) }),
    ).toEqual(warning("timeout", T(5)));
    expect(resolveProjectMemoryCaptureNotice(timeout(), 2, null)).toBeNull();
  });

  it("labels a refused route by what is actually wrong", () => {
    const refused: ProjectMemoryLastCaptureState = {
      outcome: "cancelled",
      reason: "unauthorized_route",
      at: T(5),
    };
    // The generic wording unless the target is an HTTP text generator without a grant.
    expect(projectMemoryCaptureNoticeLabel(refused, null)).toBe(
      PROJECT_MEMORY_CAPTURE_REASON_LABELS.unauthorized_route,
    );
    expect(projectMemoryCaptureNoticeLabel(refused, { grant: undefined })).toBe(
      PROJECT_MEMORY_UNGRANTED_HTTP_ROUTE_LABEL,
    );
    expect(
      projectMemoryCaptureNoticeLabel(refused, { grant: { includeConversationSummary: false } }),
    ).toBe(PROJECT_MEMORY_CAPTURE_REASON_LABELS.unauthorized_route);
    expect(projectMemoryCaptureNoticeLabel(warning("timeout", T(5)), { grant: undefined })).toBe(
      PROJECT_MEMORY_CAPTURE_REASON_LABELS.timeout,
    );
  });

  it.effect(
    "captureNotice follows events, refreshes from the summary, and keeps environments apart",
    () =>
      Effect.gen(function* () {
        let local: ProjectMemorySummary["lastCapture"];
        let summaryReads = 0;
        const localEvents = yield* Queue.unbounded<ProjectMemoryEvent>();
        const { atoms, registry, grantScopes } = yield* makeHarness([
          {
            target: LOCAL_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.sync(() => {
                  summaryReads += 1;
                  return makeSummary(local === undefined ? {} : { lastCapture: local });
                }),
              [WS_METHODS.projectMemorySubscribeEvents]: () => Stream.fromQueue(localEvents),
            },
          },
          {
            target: REMOTE_TARGET,
            client: {
              [WS_METHODS.projectMemoryGetSummary]: () =>
                Effect.succeed(
                  makeSummary({ lastCapture: warning("blocked", T(30), "cancelled") }),
                ),
            },
          },
        ]);
        grantScopes(LOCAL_ENV, [AuthOrchestrationReadScope]);
        grantScopes(REMOTE_ENV, [AuthOrchestrationReadScope]);
        const notice = atoms.captureNotice(LOCAL_ENV, PROJECT_A);
        const summaryAtom = atoms.summary({
          environmentId: LOCAL_ENV,
          input: { projectId: PROJECT_A },
        });
        const remoteNotice = atoms.captureNotice(REMOTE_ENV, PROJECT_A);
        const expectNotice = (expected: ProjectMemoryLastCaptureState | null) =>
          waitForValue(
            registry,
            notice,
            (value) => JSON.stringify(value) === JSON.stringify(expected),
          );
        const unmountLocal = registry.mount(notice);
        const unmountRemote = registry.mount(remoteNotice);
        try {
          yield* waitForQuerySettled(registry, summaryAtom);
          expect(registry.get(notice)).toBeNull();
          // The same project on another environment keeps its own record.
          yield* waitForValue(registry, remoteNotice, (value) => value !== null);
          expect(registry.get(remoteNotice)).toEqual(warning("blocked", T(30), "cancelled"));
          expect(registry.get(notice)).toBeNull();

          // An event is shown at once, before any summary could know it.
          yield* Queue.offer(localEvents, finish("failed", T(5), "timeout"));
          yield* expectNotice(warning("timeout", T(5)));
          yield* Queue.offer(localEvents, finish("retrying", T(6), "timeout"));
          yield* Queue.offer(localEvents, finish("skipped", T(1)));
          yield* Effect.yieldNow;
          expect(registry.get(notice)).toEqual(warning("timeout", T(5)));

          // The server's record catches up, then a good capture clears it.
          local = warning("timeout", T(5));
          atoms.invalidateProject(registry, LOCAL_ENV, PROJECT_A);
          yield* waitForQuerySettled(registry, summaryAtom, (result) =>
            result._tag === "Success" ? result.value.lastCapture !== undefined : false,
          );
          expect(registry.get(notice)).toEqual(warning("timeout", T(5)));
          // A later skip clears nothing by itself; it only has the summary read again.
          const readsBeforeSkip = summaryReads;
          yield* Queue.offer(localEvents, finish("skipped", T(6)));
          yield* waitForQuerySettled(registry, summaryAtom, () => summaryReads > readsBeforeSkip);
          expect(registry.get(notice)).toEqual(warning("timeout", T(5)));
          yield* Queue.offer(localEvents, applied(T(9)));
          yield* expectNotice(null);

          // A warning that happened while nothing was listening comes from the summary.
          local = warning("unauthorized_route", T(20), "cancelled");
          atoms.invalidateProject(registry, LOCAL_ENV, PROJECT_A);
          yield* expectNotice(warning("unauthorized_route", T(20), "cancelled"));
          expect(registry.get(remoteNotice)).toEqual(warning("blocked", T(30), "cancelled"));
        } finally {
          unmountLocal();
          unmountRemote();
        }
      }),
  );
});

function waitForValue<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
) {
  return Effect.gen(function* () {
    const settled = yield* Deferred.make<A>();
    const unsubscribe = registry.subscribe(
      atom,
      (value) => {
        if (predicate(value)) Deferred.doneUnsafe(settled, Exit.succeed(value));
      },
      { immediate: true },
    );
    return yield* Deferred.await(settled).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
  });
}
