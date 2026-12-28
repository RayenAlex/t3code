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

export interface UnifiedPushNativeState {
  readonly enabled: boolean;
  readonly phase: UnifiedPushNativePhase;
  readonly environmentId: string | null;
  readonly deviceId: string | null;
  readonly endpoint: string | null;
  readonly secret: string | null;
  readonly distributor: string | null;
  readonly error: UnifiedPushNativeError | null;
  readonly revision: number;
  readonly lastReceivedAt: number | null;
  /** Whether this phone wants the ongoing Live Update card over UnifiedPush. */
  readonly liveUpdates: boolean;
  readonly activitySubscriptionId?: string;
}

const NativeState = Schema.Struct({
  enabled: Schema.Boolean,
  phase: NativePhase,
  // Snapshots written before environments were tracked carry no `environmentId`; `null` never registers.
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
const decodeNativeState = Schema.decodeSync(Schema.fromJsonString(NativeState));
const UNSUPPORTED_NATIVE_STATE: UnifiedPushNativeState = {
  enabled: false,
  phase: "unsupported",
  environmentId: null,
  deviceId: null,
  endpoint: null,
  secret: null,
  distributor: null,
  error: "unsupported",
  revision: 0,
  lastReceivedAt: null,
  liveUpdates: false,
};

export function decodeUnifiedPushNativeState(raw: string): UnifiedPushNativeState {
  try {
    const state = decodeNativeState(raw);
    return {
      ...state,
      environmentId: state.environmentId ?? null,
      liveUpdates: state.liveUpdates ?? false,
    };
  } catch {
    return UNSUPPORTED_NATIVE_STATE;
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

export interface UnifiedPushSyncInput {
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly previousBinding: UnifiedPushBinding | null;
  readonly native: UnifiedPushNativeState;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly permittedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly lastSyncedRevision: number | null;
  readonly lastSyncedLiveUpdates?: boolean;
  readonly force: boolean;
  /** True when the target server advertises `capabilities.unifiedPushLiveUpdates`. */
  readonly serverSupportsLiveUpdates: boolean;
}

export type UnifiedPushSyncAction =
  | { readonly type: "unregister"; readonly binding: UnifiedPushBinding }
  | {
      readonly type: "register";
      readonly environmentId: EnvironmentId;
      readonly input: UnifiedPushRegisterInput;
      readonly revision: number;
    }
  | {
      readonly type: "wait";
      readonly reason: "offline" | "permission" | "endpoint" | "environment";
    }
  | { readonly type: "none" };

type Executable = Extract<UnifiedPushSyncAction, { readonly type: "register" | "unregister" }>;

const wait = (
  reason: "offline" | "permission" | "endpoint" | "environment",
): UnifiedPushSyncAction => ({
  type: "wait",
  reason,
});

export function planUnifiedPushSync(input: UnifiedPushSyncInput): UnifiedPushSyncAction {
  const { native, previousBinding, targetEnvironmentId } = input;
  const { environmentId, deviceId, endpoint, secret } = native;
  if (
    previousBinding !== null &&
    (!native.enabled ||
      native.phase === "unregistered" ||
      (targetEnvironmentId !== null && targetEnvironmentId !== previousBinding.environmentId) ||
      (deviceId !== null && deviceId !== previousBinding.deviceId))
  ) {
    const { environmentId: boundEnvironmentId } = previousBinding;
    if (!input.connectedEnvironmentIds.has(boundEnvironmentId)) return wait("offline");
    if (!input.permittedEnvironmentIds.has(boundEnvironmentId)) return wait("permission");
    return { type: "unregister", binding: previousBinding };
  }
  if (!native.enabled || native.phase === "disabled") return { type: "none" };
  if (targetEnvironmentId === null) return wait("environment");
  if (!input.connectedEnvironmentIds.has(targetEnvironmentId)) return wait("offline");
  if (!input.permittedEnvironmentIds.has(targetEnvironmentId)) return wait("permission");
  // Credentials are only ever sent to the environment native obtained them for; force cannot bypass this.
  if (environmentId === null || environmentId !== targetEnvironmentId) {
    return wait("environment");
  }
  if (deviceId === null || endpoint === null || secret === null || native.phase !== "ready") {
    return wait("endpoint");
  }
  const liveUpdates = native.liveUpdates && input.serverSupportsLiveUpdates;
  if (
    !input.force &&
    previousBinding !== null &&
    previousBinding.deviceId === deviceId &&
    input.lastSyncedRevision === native.revision &&
    (input.lastSyncedLiveUpdates ?? false) === liveUpdates
  ) {
    return { type: "none" };
  }
  return {
    type: "register",
    environmentId: targetEnvironmentId,
    input: {
      deviceId,
      endpoint,
      secret,
      // Older servers only accept alert pushes; omit the flag unless the server opted in too.
      ...(liveUpdates ? { liveUpdates: true } : {}),
      ...(input.serverSupportsLiveUpdates && native.activitySubscriptionId !== undefined
        ? { activitySubscriptionId: native.activitySubscriptionId }
        : {}),
    },
    revision: native.revision,
  };
}

export interface UnifiedPushSyncDriver {
  readonly read: () => Promise<UnifiedPushSyncInput>;
  /**
   * Resolves only once the next `read()` reflects the finished action and any `force` that
   * asked for it is spent.
   */
  readonly execute: (action: Executable) => Promise<void>;
  readonly onFailure: (error: unknown) => void;
}

export interface UnifiedPushSynchronizer {
  readonly requestSync: () => Promise<void>;
  readonly dispose: () => void;
}

// An error handler that itself requests a sync would otherwise keep a failing driver reading forever.
const MAX_CONSECUTIVE_READ_RETRIES = 2;

export function createUnifiedPushSynchronizer(
  driver: UnifiedPushSyncDriver,
): UnifiedPushSynchronizer {
  let running: Promise<void> | null = null;
  let dirty = false;
  let disposed = false;

  const cycle = async (): Promise<void> => {
    let attempted: Executable[] = [];
    let consecutiveReadFailures = 0;
    try {
      do {
        dirty = false;
        let input: UnifiedPushSyncInput;
        try {
          input = await driver.read();
        } catch (error) {
          driver.onFailure(error);
          consecutiveReadFailures += 1;
          if (!dirty || consecutiveReadFailures > MAX_CONSECUTIVE_READ_RETRIES) return;
          continue;
        }
        consecutiveReadFailures = 0;
        const action = planUnifiedPushSync(input);
        if (disposed) return;
        if (action.type === "none" || action.type === "wait") {
          if (!dirty) return;
          continue;
        }
        // A plan that repeats an action attempted since the last success makes no progress.
        if (attempted.some((item) => sameData(item, action))) return;
        attempted.push(action);
        try {
          await driver.execute(action);
        } catch (error) {
          driver.onFailure(error);
          if (!dirty) return;
          continue;
        }
        attempted = [action];
      } while (!disposed);
    } catch (error) {
      driver.onFailure(error);
    } finally {
      running = null;
    }
  };

  return {
    requestSync: () => {
      if (running !== null) {
        dirty = true;
        return running;
      }
      if (disposed) return Promise.resolve();
      const settled = Promise.withResolvers<void>();
      running = settled.promise;
      void cycle().then(
        () => settled.resolve(),
        (error: unknown) => settled.reject(error),
      );
      return settled.promise;
    },
    dispose: () => {
      disposed = true;
    },
  };
}
