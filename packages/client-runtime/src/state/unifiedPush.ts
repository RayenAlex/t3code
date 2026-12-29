import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UnifiedPushActivitySubscriptionId,
  type UnifiedPushRegisterInput,
} from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { sameData } from "./sameData.ts";

const NativePhase = Schema.Literals([
  "disabled",
  "registering",
  "ready",
  "temporarily_unavailable",
  "unregistered",
  "error",
  "unsupported",
]);
const NativeError = Schema.Literals([
  "no_distributor",
  "permission_denied",
  "channel_blocked",
  "registration_failed",
  "invalid_endpoint",
  "storage_error",
  "unsupported",
]);

export type UnifiedPushNativePhase = typeof NativePhase.Type;
export type UnifiedPushNativeError = typeof NativeError.Type;

export interface UnifiedPushNativeRegistrationV2 {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly phase: UnifiedPushNativePhase;
  readonly endpoint: string | null;
  readonly secret: string | null;
  readonly activitySubscriptionId: string | null;
  readonly revision: number;
  readonly lastReceivedAt: number | null;
  readonly error: UnifiedPushNativeError | null;
  readonly needsActivityRefresh?: boolean;
}

export interface UnifiedPushNativeStateV2 {
  readonly version: 2;
  readonly enabled: boolean;
  readonly liveUpdates: boolean;
  readonly distributor: string | null;
  readonly scheme: string;
  readonly revision: number;
  readonly error: UnifiedPushNativeError | null;
  readonly registrations: ReadonlyArray<UnifiedPushNativeRegistrationV2>;
}

const NativeRegistrationV2 = Schema.Struct({
  environmentId: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  deviceId: Schema.NonEmptyString,
  phase: NativePhase,
  endpoint: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Schema.String),
  activitySubscriptionId: Schema.NullOr(UnifiedPushActivitySubscriptionId),
  revision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  lastReceivedAt: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(NativeError),
  needsActivityRefresh: Schema.optionalKey(Schema.Boolean),
});

const NativeStateV2 = Schema.Struct({
  version: Schema.Literal(2),
  enabled: Schema.Boolean,
  liveUpdates: Schema.Boolean,
  distributor: Schema.NullOr(Schema.String),
  scheme: Schema.String,
  revision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  error: Schema.NullOr(NativeError),
  registrations: Schema.Array(NativeRegistrationV2),
});

const LegacyNativeStateV1 = Schema.Struct({
  enabled: Schema.Boolean,
  phase: NativePhase,
  environmentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  deviceId: Schema.NullOr(Schema.String),
  endpoint: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Schema.String),
  distributor: Schema.NullOr(Schema.String),
  error: Schema.NullOr(NativeError),
  revision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  lastReceivedAt: Schema.NullOr(Schema.Number),
  liveUpdates: Schema.optionalKey(Schema.Boolean),
  activitySubscriptionId: Schema.optionalKey(UnifiedPushActivitySubscriptionId),
});

const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeNativeStateV2 = Schema.decodeUnknownSync(NativeStateV2);
const decodeLegacyNativeStateV1 = Schema.decodeUnknownSync(LegacyNativeStateV1);

export const UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE: UnifiedPushNativeStateV2 = {
  version: 2,
  enabled: false,
  liveUpdates: false,
  distributor: null,
  scheme: "",
  revision: 0,
  error: "unsupported",
  registrations: [],
};

export function isUnifiedPushNativeUnavailable(state: UnifiedPushNativeStateV2): boolean {
  return (
    !state.enabled &&
    state.registrations.length === 0 &&
    (state.error === "unsupported" || state.error === "storage_error")
  );
}

/**
 * Decodes v2 snapshots and migrates valid v1 snapshots in memory. Unknown versions or malformed
 * payloads decode to unsupported so sync never treats corruption as "all disabled".
 */
export function decodeUnifiedPushNativeState(raw: string): UnifiedPushNativeStateV2 {
  let parsed: unknown;
  try {
    parsed = decodeJson(raw);
  } catch {
    return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
  }
  if ("version" in parsed) {
    if ((parsed as { version?: unknown }).version !== 2) {
      return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
    }
    try {
      return decodeNativeStateV2(parsed);
    } catch {
      return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
    }
  }
  try {
    const legacy = decodeLegacyNativeStateV1(parsed);
    if (legacy.phase === "unsupported") return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
    const registrations: UnifiedPushNativeRegistrationV2[] =
      legacy.enabled &&
      typeof legacy.environmentId === "string" &&
      legacy.environmentId.length > 0 &&
      typeof legacy.deviceId === "string" &&
      legacy.deviceId.length > 0
        ? [
            {
              environmentId: legacy.environmentId,
              instanceId: "default",
              deviceId: legacy.deviceId,
              phase: legacy.phase,
              endpoint: legacy.endpoint,
              secret: legacy.secret,
              activitySubscriptionId: legacy.activitySubscriptionId ?? null,
              revision: legacy.revision,
              lastReceivedAt: legacy.lastReceivedAt,
              error: legacy.error,
            },
          ]
        : [];
    return {
      version: 2,
      enabled: registrations.length > 0 ? legacy.enabled : false,
      liveUpdates: legacy.liveUpdates ?? false,
      distributor: legacy.distributor,
      scheme: "",
      revision: legacy.revision,
      error: registrations.length === 0 ? legacy.error : null,
      registrations,
    };
  } catch {
    return UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;
  }
}

export function unifiedPushLiveUpdateEnvironmentIds(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
): ReadonlySet<EnvironmentId> {
  return new Set(
    [...configs]
      .filter(([, config]) => config.environment.capabilities.unifiedPushLiveUpdates === true)
      .map(([id]) => id),
  );
}

export interface UnifiedPushBinding {
  readonly environmentId: EnvironmentId;
  readonly deviceId: string;
}

export interface UnifiedPushPreferencesState {
  readonly unifiedPushEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly unifiedPushBindings: ReadonlyArray<UnifiedPushBinding>;
  readonly unifiedPushPendingUnregisters: ReadonlyArray<UnifiedPushBinding>;
}

export interface LegacyUnifiedPushPreferences {
  readonly unifiedPushEnvironmentId?: EnvironmentId | null;
  readonly unifiedPushBinding?: UnifiedPushBinding | null;
  readonly unifiedPushEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly unifiedPushBindings?: ReadonlyArray<UnifiedPushBinding>;
  readonly unifiedPushPendingUnregisters?: ReadonlyArray<UnifiedPushBinding>;
}

const bindingKey = (binding: UnifiedPushBinding): string =>
  `${binding.environmentId}\0${binding.deviceId}`;

export function dedupeEnvironmentIds(
  ids: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  const seen = new Set<EnvironmentId>();
  const out: EnvironmentId[] = [];
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function dedupeUnifiedPushBindings(
  bindings: ReadonlyArray<UnifiedPushBinding>,
): ReadonlyArray<UnifiedPushBinding> {
  const seen = new Set<string>();
  const out: UnifiedPushBinding[] = [];
  for (const binding of bindings) {
    if (binding.environmentId.length === 0 || binding.deviceId.length === 0) continue;
    const key = bindingKey(binding);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(binding);
  }
  return out;
}

/**
 * Moves active bindings for disabled environments into `unifiedPushPendingUnregisters` so offline
 * disables immediately appear in the sync queue and Settings UI pending-removal status.
 */
export function moveUnifiedPushBindingsToPending(
  bindings: ReadonlyArray<UnifiedPushBinding>,
  pendingUnregisters: ReadonlyArray<UnifiedPushBinding>,
  environmentIds?: ReadonlySet<EnvironmentId>,
): {
  readonly unifiedPushBindings: ReadonlyArray<UnifiedPushBinding>;
  readonly unifiedPushPendingUnregisters: ReadonlyArray<UnifiedPushBinding>;
} {
  const moved: UnifiedPushBinding[] = [];
  const kept: UnifiedPushBinding[] = [];
  for (const binding of bindings) {
    if (environmentIds === undefined || environmentIds.has(binding.environmentId)) {
      moved.push(binding);
    } else {
      kept.push(binding);
    }
  }
  return {
    unifiedPushBindings: kept,
    unifiedPushPendingUnregisters: dedupeUnifiedPushBindings([...pendingUnregisters, ...moved]),
  };
}

export function hasV2UnifiedPushPreferences(input: LegacyUnifiedPushPreferences): boolean {
  return (
    input.unifiedPushEnvironmentIds !== undefined ||
    input.unifiedPushBindings !== undefined ||
    input.unifiedPushPendingUnregisters !== undefined
  );
}

export function migrateUnifiedPushPreferences(
  input: LegacyUnifiedPushPreferences,
): UnifiedPushPreferencesState {
  if (hasV2UnifiedPushPreferences(input)) {
    return {
      unifiedPushEnvironmentIds: dedupeEnvironmentIds(input.unifiedPushEnvironmentIds ?? []),
      unifiedPushBindings: dedupeUnifiedPushBindings(input.unifiedPushBindings ?? []),
      unifiedPushPendingUnregisters: dedupeUnifiedPushBindings(
        input.unifiedPushPendingUnregisters ?? [],
      ),
    };
  }
  return {
    unifiedPushEnvironmentIds:
      input.unifiedPushEnvironmentId != null && input.unifiedPushEnvironmentId.length > 0
        ? [input.unifiedPushEnvironmentId]
        : [],
    unifiedPushBindings:
      input.unifiedPushBinding != null ? dedupeUnifiedPushBindings([input.unifiedPushBinding]) : [],
    unifiedPushPendingUnregisters: [],
  };
}

/**
 * Resolves a conflict when migrating legacy single-server JS preferences against an already-migrated
 * live native `"default"` registration. The live native registration wins and any mismatched legacy
 * binding is queued for remote removal.
 */
export function reconcileMigratedUnifiedPushPreferences(
  preferences: UnifiedPushPreferencesState,
  native: UnifiedPushNativeStateV2,
): { readonly next: UnifiedPushPreferencesState; readonly changed: boolean } {
  if (isUnifiedPushNativeUnavailable(native) || !native.enabled) {
    return { next: preferences, changed: false };
  }
  const migratedLive = native.registrations.find(
    (registration) =>
      registration.instanceId === "default" &&
      registration.endpoint !== null &&
      registration.secret !== null,
  );
  if (migratedLive === undefined) return { next: preferences, changed: false };

  const liveEnvId = migratedLive.environmentId as EnvironmentId;
  const targetMatches =
    preferences.unifiedPushEnvironmentIds.length === 1 &&
    preferences.unifiedPushEnvironmentIds[0] === liveEnvId;
  const mismatchedBindings = preferences.unifiedPushBindings.filter(
    (binding) => binding.environmentId !== liveEnvId || binding.deviceId !== migratedLive.deviceId,
  );
  const matchingBindings = preferences.unifiedPushBindings.filter(
    (binding) => binding.environmentId === liveEnvId && binding.deviceId === migratedLive.deviceId,
  );
  if (targetMatches && mismatchedBindings.length === 0) {
    return { next: preferences, changed: false };
  }
  return {
    next: {
      unifiedPushEnvironmentIds: [liveEnvId],
      unifiedPushBindings: matchingBindings,
      unifiedPushPendingUnregisters: dedupeUnifiedPushBindings([
        ...preferences.unifiedPushPendingUnregisters,
        ...mismatchedBindings,
      ]),
    },
    changed: true,
  };
}

export interface UnifiedPushEnvSyncState {
  readonly lastSyncedRevision: number | null;
  readonly lastSyncedLiveUpdates: boolean;
  readonly lastSyncedInstanceId: string | null;
  readonly lastSyncedDeviceId: string | null;
  readonly force: boolean;
}

export interface UnifiedPushMultiSyncInput {
  readonly targetEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly bindings: ReadonlyArray<UnifiedPushBinding>;
  readonly pendingUnregisters: ReadonlyArray<UnifiedPushBinding>;
  readonly native: UnifiedPushNativeStateV2;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly permittedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly liveUpdateEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly catalogEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly envStates: ReadonlyMap<EnvironmentId, UnifiedPushEnvSyncState>;
}

export type UnifiedPushSyncAction =
  | { readonly type: "unregister"; readonly binding: UnifiedPushBinding }
  | {
      readonly type: "register";
      readonly environmentId: EnvironmentId;
      readonly instanceId: string;
      readonly input: UnifiedPushRegisterInput;
      readonly revision: number;
    }
  | {
      readonly type: "wait";
      readonly reason: "offline" | "permission" | "endpoint" | "environment";
    }
  | { readonly type: "none" };

export type UnifiedPushExecutableAction = Extract<
  UnifiedPushSyncAction,
  { readonly type: "register" | "unregister" }
>;

const wait = (
  reason: "offline" | "permission" | "endpoint" | "environment",
): UnifiedPushSyncAction => ({
  type: "wait",
  reason,
});

export function unifiedPushEnvironmentIdsForSync(
  input: UnifiedPushMultiSyncInput,
): ReadonlyArray<EnvironmentId> {
  const ids = new Set<EnvironmentId>();
  for (const id of input.targetEnvironmentIds) ids.add(id);
  for (const registration of input.native.registrations) {
    ids.add(registration.environmentId as EnvironmentId);
  }
  for (const binding of input.bindings) ids.add(binding.environmentId);
  for (const pending of input.pendingUnregisters) ids.add(pending.environmentId);
  return [...ids];
}

export function planUnifiedPushEnvironmentSync(
  environmentId: EnvironmentId,
  input: UnifiedPushMultiSyncInput,
): UnifiedPushSyncAction {
  const { native } = input;
  if (isUnifiedPushNativeUnavailable(native)) return { type: "none" };

  const isTarget =
    native.enabled &&
    input.targetEnvironmentIds.includes(environmentId) &&
    input.catalogEnvironmentIds.has(environmentId);
  const registration =
    native.registrations.find((item) => item.environmentId === environmentId) ?? null;
  const envBindings = input.bindings.filter((item) => item.environmentId === environmentId);
  const envPending = input.pendingUnregisters.filter(
    (item) => item.environmentId === environmentId,
  );
  const connected = input.connectedEnvironmentIds.has(environmentId);
  const permitted = input.permittedEnvironmentIds.has(environmentId);
  const envState = input.envStates.get(environmentId);

  const staleBindings = envBindings.filter(
    (binding) =>
      !isTarget ||
      registration === null ||
      registration.phase === "unregistered" ||
      registration.deviceId !== binding.deviceId,
  );
  const removablePending = envPending.filter(
    (pending) =>
      !(
        isTarget &&
        registration !== null &&
        registration.phase !== "unregistered" &&
        registration.deviceId === pending.deviceId
      ),
  );
  const nextUnregister = staleBindings[0] ?? removablePending[0];
  if (nextUnregister !== undefined) {
    if (!connected) return wait("offline");
    if (!permitted) return wait("permission");
    return { type: "unregister", binding: nextUnregister };
  }

  if (!isTarget) return { type: "none" };
  if (!connected) return wait("offline");
  if (!permitted) return wait("permission");
  if (
    registration === null ||
    registration.endpoint === null ||
    registration.secret === null ||
    registration.phase !== "ready"
  ) {
    return wait("endpoint");
  }

  const serverSupportsLiveUpdates = input.liveUpdateEnvironmentIds.has(environmentId);
  const liveUpdates = native.liveUpdates && serverSupportsLiveUpdates;
  const hasMatchingBinding = envBindings.some(
    (binding) => binding.deviceId === registration.deviceId,
  );
  const hasPendingForCurrentDevice = envPending.some(
    (pending) => pending.deviceId === registration.deviceId,
  );
  if (
    !envState?.force &&
    hasMatchingBinding &&
    !hasPendingForCurrentDevice &&
    envState?.lastSyncedRevision === registration.revision &&
    envState.lastSyncedInstanceId === registration.instanceId &&
    envState.lastSyncedDeviceId === registration.deviceId &&
    envState.lastSyncedLiveUpdates === liveUpdates
  ) {
    return { type: "none" };
  }

  return {
    type: "register",
    environmentId,
    instanceId: registration.instanceId,
    input: {
      deviceId: registration.deviceId,
      endpoint: registration.endpoint,
      secret: registration.secret,
      ...(liveUpdates ? { liveUpdates: true } : {}),
      ...(serverSupportsLiveUpdates && registration.activitySubscriptionId !== null
        ? { activitySubscriptionId: registration.activitySubscriptionId }
        : {}),
    },
    revision: registration.revision,
  };
}

export interface UnifiedPushMultiSyncDriver {
  /** Resolves `null` while native state, preferences, or catalog are not yet loaded. */
  readonly read: () => Promise<UnifiedPushMultiSyncInput | null>;
  readonly execute: (action: UnifiedPushExecutableAction) => Promise<void>;
  readonly onFailure: (environmentId: EnvironmentId | null, error: unknown) => void;
}

export interface UnifiedPushSynchronizer {
  readonly requestSync: () => Promise<void>;
  readonly dispose: () => void;
}

const MAX_CONSECUTIVE_READ_RETRIES = 2;
const MAX_CONCURRENT_ENVIRONMENTS = 3;

const actionEnvironmentId = (action: UnifiedPushExecutableAction): EnvironmentId =>
  action.type === "register" ? action.environmentId : action.binding.environmentId;

/**
 * Coordinates independent per-environment UnifiedPush syncs: strictly serial per server, up to
 * three servers in flight, with isolated errors and repeat-action loop protection.
 */
export function createUnifiedPushMultiSynchronizer(
  driver: UnifiedPushMultiSyncDriver,
): UnifiedPushSynchronizer {
  let disposed = false;
  let scheduling = false;
  let dirtyGlobal = false;
  let syncEpoch = 0;
  let latestSnapshotEpoch = 0;
  let consecutiveReadFailures = 0;
  let activeDrain: Promise<void> | null = null;
  const inFlight = new Set<EnvironmentId>();
  const dirtyEnvs = new Set<EnvironmentId>();
  const queuedEnvs: EnvironmentId[] = [];
  const waiters = new Set<() => void>();

  const markInFlightDirty = () => {
    for (const id of inFlight) dirtyEnvs.add(id);
  };

  const finishIfIdle = () => {
    if (scheduling || inFlight.size > 0 || queuedEnvs.length > 0 || dirtyGlobal) return;
    if (waiters.size === 0) return;
    const resolveAll = [...waiters];
    waiters.clear();
    activeDrain = null;
    for (const resolve of resolveAll) resolve();
  };

  const runEnvironment = async (
    environmentId: EnvironmentId,
    snapshot: UnifiedPushMultiSyncInput,
    snapshotEpoch: number,
  ) => {
    let attempted: UnifiedPushExecutableAction[] = [];
    try {
      let currentSnapshot: UnifiedPushMultiSyncInput | null = snapshot;
      let currentEpoch = snapshotEpoch;
      while (!disposed) {
        if (currentSnapshot === null) {
          if (scheduling || dirtyGlobal) return;
          dirtyEnvs.delete(environmentId);
          const readEpoch = syncEpoch;
          let readError: unknown = null;
          let failed = false;
          try {
            currentSnapshot = await driver.read();
          } catch (error) {
            failed = true;
            readError = error;
          }
          if (disposed) return;
          // Discard reads started before a newer global sync epoch; adopt the newer snapshot if ready.
          const stale =
            readEpoch !== syncEpoch || scheduling || dirtyGlobal || dirtyEnvs.has(environmentId);
          if (stale) {
            if (scheduling || dirtyGlobal) return;
            if (latestSnapshot !== null && latestSnapshotEpoch === syncEpoch) {
              currentSnapshot = latestSnapshot;
              currentEpoch = latestSnapshotEpoch;
              dirtyEnvs.delete(environmentId);
            } else {
              if (failed) driver.onFailure(environmentId, readError);
              return;
            }
          } else {
            if (failed) {
              driver.onFailure(environmentId, readError);
              return;
            }
            if (currentSnapshot === null) return;
            currentEpoch = readEpoch;
          }
        } else {
          if (currentEpoch !== syncEpoch || scheduling || dirtyGlobal) {
            if (scheduling || dirtyGlobal) return;
            currentSnapshot = null;
            continue;
          }
          dirtyEnvs.delete(environmentId);
        }
        const action = planUnifiedPushEnvironmentSync(environmentId, currentSnapshot);
        currentSnapshot = null;
        if (action.type === "none" || action.type === "wait") {
          if (!dirtyEnvs.has(environmentId)) return;
          continue;
        }
        if (attempted.some((item) => sameData(item, action))) return;
        attempted.push(action);
        try {
          await driver.execute(action);
        } catch (error) {
          driver.onFailure(actionEnvironmentId(action), error);
          if (!dirtyEnvs.has(environmentId)) return;
          continue;
        }
        attempted = [action];
      }
    } finally {
      inFlight.delete(environmentId);
      pumpQueue();
    }
  };

  let latestSnapshot: UnifiedPushMultiSyncInput | null = null;

  const pumpQueue = () => {
    if (disposed) {
      queuedEnvs.length = 0;
      dirtyGlobal = false;
      finishIfIdle();
      return;
    }
    // Wait for any pending fresh read before launching queued envs so stale snapshots never execute.
    if (scheduling || dirtyGlobal) {
      if (!scheduling && dirtyGlobal) void schedule();
      return;
    }
    if (latestSnapshot === null) {
      if (inFlight.size === 0) {
        queuedEnvs.length = 0;
        finishIfIdle();
      }
      return;
    }
    while (inFlight.size < MAX_CONCURRENT_ENVIRONMENTS && queuedEnvs.length > 0) {
      const nextEnv = queuedEnvs.shift();
      if (nextEnv === undefined || inFlight.has(nextEnv)) continue;
      inFlight.add(nextEnv);
      void runEnvironment(nextEnv, latestSnapshot, latestSnapshotEpoch);
    }
    finishIfIdle();
  };

  const schedule = async (): Promise<void> => {
    if (disposed || scheduling) return;
    scheduling = true;
    try {
      do {
        dirtyGlobal = false;
        syncEpoch += 1;
        const readEpoch = syncEpoch;
        markInFlightDirty();
        let snapshot: UnifiedPushMultiSyncInput | null;
        try {
          snapshot = await driver.read();
        } catch (error) {
          latestSnapshot = null;
          driver.onFailure(null, error);
          consecutiveReadFailures += 1;
          if (!dirtyGlobal || consecutiveReadFailures > MAX_CONSECUTIVE_READ_RETRIES) {
            queuedEnvs.length = 0;
            dirtyGlobal = false;
            return;
          }
          continue;
        }
        consecutiveReadFailures = 0;
        if (disposed) {
          latestSnapshot = null;
          queuedEnvs.length = 0;
          dirtyGlobal = false;
          return;
        }
        if (snapshot === null || isUnifiedPushNativeUnavailable(snapshot.native)) {
          latestSnapshot = null;
          queuedEnvs.length = 0;
          if (dirtyGlobal) continue;
          return;
        }
        if (dirtyGlobal) continue;
        latestSnapshot = snapshot;
        latestSnapshotEpoch = readEpoch;
        queuedEnvs.length = 0;
        const envIds = unifiedPushEnvironmentIdsForSync(snapshot);
        for (const environmentId of envIds) {
          if (inFlight.has(environmentId)) {
            dirtyEnvs.add(environmentId);
          } else if (!queuedEnvs.includes(environmentId)) {
            queuedEnvs.push(environmentId);
          }
        }
      } while (!disposed && dirtyGlobal);
    } finally {
      scheduling = false;
      pumpQueue();
    }
  };

  return {
    requestSync: () => {
      if (disposed) return Promise.resolve();
      const promise =
        activeDrain ??
        new Promise<void>((resolve) => {
          waiters.add(resolve);
        });
      activeDrain = promise;
      syncEpoch += 1;
      dirtyGlobal = true;
      markInFlightDirty();
      if (!scheduling) void schedule();
      return promise;
    },
    dispose: () => {
      disposed = true;
      queuedEnvs.length = 0;
      dirtyGlobal = false;
      const resolveAll = [...waiters];
      waiters.clear();
      activeDrain = null;
      for (const resolve of resolveAll) resolve();
    },
  };
}
