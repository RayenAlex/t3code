import { AuthSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  UnifiedPushDeviceId,
  UnifiedPushDeliveryErrorCode,
  UnifiedPushError,
  UnifiedPushSecret,
  type UnifiedPushDeviceInput,
  type UnifiedPushRegisterInput,
  type UnifiedPushStatus,
} from "@t3tools/contracts/rpc";
import { subagentUserWait } from "@t3tools/shared/agentAwareness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Mac from "effect/crypto/Mac";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  type AgentAwarenessSource,
  makeAgentAwarenessPublishWorker,
  resolveAgentAwarenessRelayPublishSnapshot,
  shouldPublishAgentAwarenessEvent,
  terminalWorkSinceStart,
} from "./AgentAwarenessRelay.ts";
import * as Delivery from "./unifiedPushDelivery.ts";

export interface UnifiedPushSource extends AgentAwarenessSource {
  readonly sessions: Pick<SessionStore.SessionStore["Service"], "verifyActive">;
}

export class LocalUnifiedPushService extends Context.Service<
  LocalUnifiedPushService,
  {
    readonly register: (
      session: AuthenticatedSession,
      input: UnifiedPushRegisterInput,
    ) => Effect.Effect<UnifiedPushStatus, UnifiedPushError>;
    readonly unregister: (
      session: AuthenticatedSession,
      input: UnifiedPushDeviceInput,
    ) => Effect.Effect<UnifiedPushStatus, UnifiedPushError>;
    readonly status: (
      session: AuthenticatedSession,
      input: UnifiedPushDeviceInput,
    ) => Effect.Effect<UnifiedPushStatus, UnifiedPushError>;
    readonly test: (
      session: AuthenticatedSession,
      input: UnifiedPushDeviceInput,
    ) => Effect.Effect<UnifiedPushStatus, UnifiedPushError>;
    readonly drain: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/LocalUnifiedPushService") {}

export const UNIFIED_PUSH_DEVICES_SECRET = "unified-push-devices-v1";

const RegistryDevice = Schema.Struct({
  deviceId: UnifiedPushDeviceId,
  endpoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  secret: UnifiedPushSecret,
  sessionId: AuthSessionId,
  subject: Schema.String,
  registeredAt: Schema.String,
  generation: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  lastAttemptAt: Schema.NullOr(Schema.String),
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(UnifiedPushDeliveryErrorCode),
  lastHttpStatus: Schema.NullOr(Schema.Number),
});
type RegistryDevice = typeof RegistryDevice.Type;

const Registry = Schema.Struct({
  version: Schema.Literal(1),
  devices: Schema.Array(RegistryDevice),
});
type Registry = typeof Registry.Type;

const RegistryJson = Schema.fromJsonString(Registry);
const decodeRegistry = Schema.decodeUnknownOption(RegistryJson);
const encodeRegistry = Schema.encodeSync(RegistryJson);

const ANNOUNCED_MAX_ENTRIES = 1024;
const EXPIRED_STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const EXPIRED_MAX_ENTRIES = 64;

const UNREGISTERED: UnifiedPushStatus = {
  registered: false,
  registeredAt: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastHttpStatus: null,
};

type PendingChildWait = NonNullable<
  Parameters<typeof resolveAgentAwarenessRelayPublishSnapshot>[0]["pendingSubagentRequest"]
>;

interface ChildWait {
  readonly wait: PendingChildWait;
  readonly child: AgentAwarenessThread;
}

type NotSentReason = "registration" | "session";

type DeliveryAttempt =
  | { readonly sent: false; readonly reason: NotSentReason }
  | { readonly sent: true; readonly outcome: Delivery.UnifiedPushOutcome };

type WireResult =
  | { readonly kind: "not-sent" }
  | { readonly kind: "response"; readonly response: Response }
  | { readonly kind: "network" }
  | { readonly kind: "timeout" };

type SessionState = "active" | "revoked" | "unavailable";

const REGISTRATION_GONE: DeliveryAttempt = { sent: false, reason: "registration" };
const SESSION_UNVERIFIED: DeliveryAttempt = { sent: false, reason: "session" };
const WIRE_NOT_SENT: WireResult = { kind: "not-sent" };
const WIRE_NETWORK: WireResult = { kind: "network" };
const WIRE_TIMEOUT: WireResult = { kind: "timeout" };

const sentAttempt = (outcome: Delivery.UnifiedPushOutcome): DeliveryAttempt => ({
  sent: true,
  outcome,
});

interface DeliveryStatusFields {
  readonly lastAttemptAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastError: UnifiedPushDeliveryErrorCode | null;
  readonly lastHttpStatus: number | null;
}

const storageError = (message: string) => new UnifiedPushError({ code: "storage_error", message });

const owns = (record: RegistryDevice, session: AuthenticatedSession) =>
  record.subject === session.subject;

const toStatus = (record: RegistryDevice): UnifiedPushStatus => ({
  registered: true,
  registeredAt: record.registeredAt,
  lastAttemptAt: record.lastAttemptAt,
  lastSuccessAt: record.lastSuccessAt,
  lastError: record.lastError,
  lastHttpStatus: record.lastHttpStatus,
});

const findDevice = (registry: Registry, deviceId: string) =>
  registry.devices.find((device) => device.deviceId === deviceId);

const upsertDevice = (registry: Registry, record: RegistryDevice): Registry => ({
  version: 1,
  devices: registry.devices.some((device) => device.deviceId === record.deviceId)
    ? registry.devices.map((device) => (device.deviceId === record.deviceId ? record : device))
    : [...registry.devices, record],
});

const sameDevice = (device: RegistryDevice, record: RegistryDevice) =>
  device.deviceId === record.deviceId && device.generation === record.generation;

const isTerminalPhase = (phase: Delivery.UnifiedPushNotifyPhase) =>
  phase === "completed" || phase === "failed";

const waitStartedAtMs = (shell: AgentAwarenessThread, waitId: string | null): number | null => {
  const request = shell.pendingRuntimeRequest;
  if (request !== null && request.id === waitId) return DateTime.toEpochMillis(request.createdAt);
  let newest: number | null = null;
  for (const task of shell.pendingBackgroundTasks ?? []) {
    if (task.needsUserAction !== true || task.needsUserActionAt == null) continue;
    const atMs = Date.parse(task.needsUserActionAt);
    if (Number.isNaN(atMs)) continue;
    if (newest === null || atMs > newest) newest = atMs;
  }
  return newest;
};

/** @public */
export const makeWithSource = Effect.fn("LocalUnifiedPushService.makeWithSource")(function* ({
  threads,
  projects,
  sessions,
}: UnifiedPushSource) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fetchFn = yield* FetchHttpClient.Fetch;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const environment = yield* HostProcess.Environment;
  const allowedOrigins = Delivery.parseUnifiedPushAllowedOrigins(
    environment[Delivery.UNIFIED_PUSH_ALLOWED_ORIGINS_ENV],
  );
  const registryLock = yield* Semaphore.make(1);
  const deliverySlots = yield* Semaphore.make(4);
  const activeDevices = new Map<string, RegistryDevice>();
  let startedAt = (yield* DateTime.now).epochMilliseconds;
  const baselineReady = yield* Deferred.make<void>();
  const pendingBatches = new Set<Deferred.Deferred<void>>();
  const announced = new Map<ThreadId, string>();
  const fallbackOccurrence = new Map<ThreadId, { readonly phase: string; readonly id: string }>();
  const waitingChildren = new Map<ThreadId, ThreadId>();
  const expiredDevices = new Map<
    string,
    { readonly subject: string; readonly expiresAt: number; readonly status: UnifiedPushStatus }
  >();
  let enqueueThread: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;

  const decodeStored = (bytes: Uint8Array) =>
    Effect.fromOption(decodeRegistry(new TextDecoder().decode(bytes)), () =>
      storageError("UnifiedPush registrations are unreadable."),
    );

  const mirror = (devices: ReadonlyArray<RegistryDevice>) => {
    activeDevices.clear();
    for (const device of devices) activeDevices.set(device.deviceId, device);
  };

  const loadRegistry: Effect.Effect<Registry, UnifiedPushError> = secrets
    .get(UNIFIED_PUSH_DEVICES_SECRET)
    .pipe(
      Effect.mapError(() => storageError("UnifiedPush registrations could not be read.")),
      Effect.flatMap((stored) =>
        Option.isNone(stored)
          ? Effect.succeed<Registry>({ version: 1, devices: [] })
          : decodeStored(stored.value),
      ),
      Effect.tap((registry) => Effect.sync(() => mirror(registry.devices))),
    );

  const saveRegistry = (registry: Registry) =>
    Effect.suspend(() =>
      secrets.set(UNIFIED_PUSH_DEVICES_SECRET, new TextEncoder().encode(encodeRegistry(registry))),
    ).pipe(
      Effect.mapError(() => storageError("UnifiedPush registrations could not be saved.")),
      Effect.andThen(Effect.sync(() => mirror(registry.devices))),
    );

  const inRegistry = <A>(use: (registry: Registry) => Effect.Effect<A, UnifiedPushError>) =>
    registryLock.withPermits(1)(loadRegistry.pipe(Effect.flatMap(use)));

  const newGeneration = random.randomBytes(16).pipe(Effect.map(Hex.encode));

  const forgetThread = (threadId: ThreadId) => {
    announced.delete(threadId);
    fallbackOccurrence.delete(threadId);
    waitingChildren.delete(threadId);
  };

  const sessionState = (sessionId: RegistryDevice["sessionId"]): Effect.Effect<SessionState> =>
    sessions.verifyActive(sessionId).pipe(
      Effect.match({
        onFailure: (cause) =>
          SessionStore.isSessionCredentialInvalidError(cause) ? "revoked" : "unavailable",
        onSuccess: () => "active" as const,
      }),
    );

  const registrationIsCurrent = Effect.fnUntraced(function* (record: RegistryDevice) {
    const current = yield* inRegistry((registry) =>
      Effect.succeed(findDevice(registry, record.deviceId) ?? null),
    ).pipe(Effect.orElseSucceed((): RegistryDevice | null => null));
    return (
      current !== null && sameDevice(current, record) && current.sessionId === record.sessionId
    );
  });

  const blockReason = Effect.fnUntraced(function* (record: RegistryDevice) {
    if (!(yield* registrationIsCurrent(record))) return "registration" as const;
    const state = yield* sessionState(record.sessionId);
    if (state === "active") return null;
    return state === "revoked" ? ("registration" as const) : ("session" as const);
  });

  const mirrorMatches = (record: RegistryDevice) => {
    const current = activeDevices.get(record.deviceId);
    return (
      current !== undefined &&
      sameDevice(current, record) &&
      current.sessionId === record.sessionId &&
      current.endpoint === record.endpoint &&
      current.secret === record.secret
    );
  };

  const signBody = Effect.fnUntraced(function* (
    record: RegistryDevice,
    message: Delivery.UnifiedPushMessage,
  ) {
    const payload = Delivery.encodeUnifiedPushPayload(message);
    const signature = yield* Delivery.signUnifiedPushPayload(mac, record.secret, payload);
    return Delivery.encodeUnifiedPushBody(payload, signature);
  });

  const postSigned = Effect.fnUntraced(function* (record: RegistryDevice, body: Uint8Array) {
    const wire = yield* Effect.tryPromise({
      try: (signal) =>
        mirrorMatches(record)
          ? Promise.resolve(
              fetchFn(record.endpoint, {
                method: "POST",
                headers: { ...Delivery.UNIFIED_PUSH_HEADERS },
                body,
                redirect: "manual",
                signal,
              }),
            ).then((response): WireResult => ({ kind: "response", response }))
          : Promise.resolve(WIRE_NOT_SENT),
      catch: () => "network" as const,
    }).pipe(
      Effect.orElseSucceed(() => WIRE_NETWORK),
      Effect.timeoutOrElse({
        duration: Delivery.UNIFIED_PUSH_REQUEST_TIMEOUT,
        orElse: () => Effect.succeed(WIRE_TIMEOUT),
      }),
    );
    if (wire.kind === "not-sent") return REGISTRATION_GONE;
    if (wire.kind === "network") return sentAttempt(Delivery.UNIFIED_PUSH_NETWORK_FAILURE);
    if (wire.kind === "timeout") return sentAttempt(Delivery.UNIFIED_PUSH_TIMEOUT_FAILURE);
    yield* Effect.sync(() => {
      void wire.response.body?.cancel().catch(() => {});
    });
    return sentAttempt(
      Delivery.classifyUnifiedPushStatus(
        wire.response.status,
        wire.response.headers.get("retry-after") ?? undefined,
      ),
    );
  });

  const attemptOnce = Effect.fnUntraced(function* (
    record: RegistryDevice,
    message: Delivery.UnifiedPushMessage,
  ) {
    const reason = yield* blockReason(record);
    if (reason !== null) return reason === "registration" ? REGISTRATION_GONE : SESSION_UNVERIFIED;
    if (!Delivery.validateUnifiedPushEndpoint(record.endpoint, allowedOrigins).ok) {
      return sentAttempt(Delivery.UNIFIED_PUSH_ENDPOINT_BLOCKED);
    }
    return yield* postSigned(record, yield* signBody(record, message));
  });

  const attemptDelivery = Effect.fnUntraced(function* (
    record: RegistryDevice,
    message: Delivery.UnifiedPushMessage,
    allowRetry: boolean,
  ) {
    const first = yield* attemptOnce(record, message);
    if (!first.sent || !allowRetry) return first;
    if (first.outcome.kind !== "failed" || !first.outcome.retryable) return first;
    yield* Effect.sleep(Delivery.unifiedPushRetryDelayMs(first.outcome.retryAfterMs));
    return yield* attemptOnce(record, message);
  });

  const pruneExpiredDevices = (nowMs: number) => {
    for (const [deviceId, entry] of expiredDevices) {
      if (entry.expiresAt <= nowMs) expiredDevices.delete(deviceId);
    }
    for (const deviceId of expiredDevices.keys()) {
      if (expiredDevices.size <= EXPIRED_MAX_ENTRIES) break;
      expiredDevices.delete(deviceId);
    }
  };

  const settle = Effect.fnUntraced(function* (
    record: RegistryDevice,
    outcome: Delivery.UnifiedPushOutcome,
  ) {
    const now = yield* DateTime.now;
    const attemptAt = DateTime.formatIso(now);
    const failed = outcome.kind === "failed";
    const code = failed ? outcome.code : "delivered";
    const fields: DeliveryStatusFields = failed
      ? {
          lastAttemptAt: attemptAt,
          lastSuccessAt: record.lastSuccessAt,
          lastError: outcome.code,
          lastHttpStatus: outcome.httpStatus,
        }
      : {
          lastAttemptAt: attemptAt,
          lastSuccessAt: attemptAt,
          lastError: null,
          lastHttpStatus: outcome.httpStatus,
        };
    if (failed && outcome.code === "endpoint_expired") {
      const status: UnifiedPushStatus = {
        registered: false,
        registeredAt: null,
        lastAttemptAt: attemptAt,
        lastSuccessAt: record.lastSuccessAt,
        lastError: "endpoint_expired",
        lastHttpStatus: outcome.httpStatus,
      };
      expiredDevices.set(record.deviceId, {
        subject: record.subject,
        expiresAt: now.epochMilliseconds + EXPIRED_STATUS_TTL_MS,
        status,
      });
      pruneExpiredDevices(now.epochMilliseconds);
      yield* inRegistry((registry) =>
        saveRegistry({
          version: 1,
          devices: registry.devices.filter((device) => !sameDevice(device, record)),
        }),
      ).pipe(
        Effect.catch(() => Effect.logWarning("unified push registry update failed", { code })),
      );
      return status;
    }
    yield* inRegistry((registry) => {
      const current = findDevice(registry, record.deviceId);
      return current !== undefined && sameDevice(current, record)
        ? saveRegistry(upsertDevice(registry, { ...current, ...fields }))
        : Effect.void;
    }).pipe(Effect.catch(() => Effect.logWarning("unified push registry update failed", { code })));
    return toStatus({ ...record, ...fields });
  });

  const deliver = attemptDelivery;

  const retainLiveSessions = Effect.fnUntraced(function* (devices: ReadonlyArray<RegistryDevice>) {
    const revoked = new Set<string>();
    const live: Array<RegistryDevice> = [];
    for (const record of devices) {
      const state = yield* sessionState(record.sessionId);
      if (state === "active") live.push(record);
      else if (state === "revoked") revoked.add(`${record.deviceId}:${record.generation}`);
    }
    if (revoked.size > 0) {
      yield* inRegistry((registry) =>
        saveRegistry({
          version: 1,
          devices: registry.devices.filter(
            (device) => !revoked.has(`${device.deviceId}:${device.generation}`),
          ),
        }),
      ).pipe(Effect.catch(() => Effect.logWarning("unified push registry cleanup failed")));
    }
    return live;
  });

  const readThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readThread(parentId);
    }
    return current?.id ?? null;
  });

  const trackChildWait = Effect.fnUntraced(function* (
    threadId: ThreadId,
    shell: AgentAwarenessThread | null,
  ) {
    const knownParent = waitingChildren.get(threadId);
    if (shell === null || shell.archivedAt !== null) {
      if (knownParent === undefined) return;
      waitingChildren.delete(threadId);
      yield* enqueueThread(knownParent);
      return;
    }
    const wait = subagentUserWait(shell);
    if (wait === null) {
      if (knownParent === undefined) return;
      waitingChildren.delete(threadId);
      yield* enqueueThread(knownParent);
      return;
    }
    const parent = knownParent ?? (yield* findTopLevelThreadId(shell));
    if (parent === null) return;
    waitingChildren.set(threadId, parent);
    yield* enqueueThread(parent);
  });

  const currentChildWait = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: ChildWait | null = null;
    for (const [childId, parent] of waitingChildren) {
      if (parent !== topLevelThreadId) continue;
      const child = yield* readThread(childId);
      if (child === null || child.archivedAt !== null) {
        waitingChildren.delete(childId);
        continue;
      }
      const wait = subagentUserWait(child);
      if (wait === null) {
        waitingChildren.delete(childId);
        continue;
      }
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.wait.updatedAt)) {
        pending = {
          child,
          wait: {
            child: { topLevelThreadId },
            requestId: wait.id,
            updatedAt: child.updatedAt,
            waitsForInput: wait.waitsForInput,
          },
        };
      }
    }
    return pending;
  });

  const fallbackIdentity = (threadId: ThreadId, phase: string, nowMs: number) => {
    const existing = fallbackOccurrence.get(threadId);
    if (existing !== undefined && existing.phase === phase) return existing.id;
    const id = `first-seen:${nowMs}`;
    fallbackOccurrence.set(threadId, { phase, id });
    return id;
  };

  const occurrenceIdFor = (
    threadId: ThreadId,
    phase: Delivery.UnifiedPushNotifyPhase,
    shell: AgentAwarenessThread,
    waitRequestId: string | null,
    nowMs: number,
  ) => {
    const stable = isTerminalPhase(phase)
      ? (shell.latestRunId ??
        (shell.latestRunCompletedAt == null ? "" : DateTime.formatIso(shell.latestRunCompletedAt)))
      : (waitRequestId ?? "");
    return stable === "" ? fallbackIdentity(threadId, phase, nowMs) : stable;
  };

  const publishThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* readThread(threadId);
    yield* trackChildWait(threadId, shell);
    if (shell === null || shell.archivedAt !== null) {
      forgetThread(threadId);
      return;
    }
    const project = yield* projects.getById(shell.projectId);
    if (Option.isNone(project)) return;
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread: Option.some(shell),
      project,
      pendingSubagentRequest: (yield* currentChildWait(threadId))?.wait ?? null,
    });
    const phase = snapshot.state?.phase;
    if (!Delivery.isUnifiedPushNotifyPhase(phase)) {
      fallbackOccurrence.delete(threadId);
      return;
    }
    if (isTerminalPhase(phase) && !terminalWorkSinceStart(shell, startedAt)) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const occurrenceId = occurrenceIdFor(threadId, phase, shell, snapshot.waitRequestId, nowMs);
    const alertId = Delivery.unifiedPushAlertId(environmentId, threadId, phase, occurrenceId);
    if (announced.get(threadId) === alertId) return;
    const devices = yield* inRegistry((registry) => Effect.succeed(registry.devices)).pipe(
      Effect.orElseSucceed((): ReadonlyArray<RegistryDevice> => []),
    );
    announced.set(threadId, alertId);
    for (const oldest of announced.keys()) {
      if (announced.size <= ANNOUNCED_MAX_ENTRIES) break;
      announced.delete(oldest);
    }
    if (devices.length === 0) return;
    const live = yield* retainLiveSessions(devices);
    if (live.length === 0) return;
    const done = yield* Deferred.make<void>();
    pendingBatches.add(done);
    yield* Effect.forEach(
      live,
      (record) =>
        deliverySlots.withPermits(1)(
          deliver(
            record,
            Delivery.buildUnifiedPushAlert({
              deviceId: record.deviceId,
              environmentId,
              threadId,
              phase,
              occurrenceId,
              projectTitle: project.value.title,
              threadTitle: shell.title,
              updatedAtMs: nowMs,
            }),
            true,
          ).pipe(
            Effect.flatMap((attempt) =>
              attempt.sent ? settle(record, attempt.outcome) : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("unified push delivery failed", { threadId, phase }),
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    ).pipe(
      Effect.ensuring(
        Deferred.succeed(done, undefined).pipe(
          Effect.asVoid,
          Effect.andThen(Effect.sync(() => pendingBatches.delete(done))),
        ),
      ),
      Effect.forkIn(scope),
    );
  });

  const worker = yield* makeAgentAwarenessPublishWorker((threadId: ThreadId) =>
    Deferred.await(baselineReady).pipe(
      Effect.andThen(publishThread(threadId)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("unified push publish failed", { threadId }),
      ),
    ),
  );
  enqueueThread = worker.enqueue;

  const buildBaseline = Effect.gen(function* () {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const projectSnapshot = yield* projects.snapshot;
    const projectById = new Map(projectSnapshot.projects.map((project) => [project.id, project]));
    const activity = yield* threads.getAgentAwarenessSnapshot(undefined);
    const startupNowMs = yield* Clock.currentTimeMillis;
    for (const shell of activity.threads) {
      if (shell.archivedAt !== null || subagentUserWait(shell) === null) continue;
      const parent = yield* findTopLevelThreadId(shell);
      if (parent !== null) waitingChildren.set(shell.id, parent);
    }
    for (const shell of activity.threads) {
      const project = projectById.get(shell.projectId);
      if (shell.archivedAt !== null || project === undefined) continue;
      const childWait = yield* currentChildWait(shell.id);
      const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
        environmentId,
        thread: Option.some(shell),
        project: Option.some(project),
        pendingSubagentRequest: childWait?.wait ?? null,
      });
      const phase = snapshot.state?.phase;
      if (!Delivery.isUnifiedPushNotifyPhase(phase) || isTerminalPhase(phase)) continue;
      const waitedSinceMs = waitStartedAtMs(
        snapshot.subagentWait !== null && childWait !== null ? childWait.child : shell,
        snapshot.waitRequestId,
      );
      if (waitedSinceMs === null || waitedSinceMs > startedAt) continue;
      announced.set(
        shell.id,
        Delivery.unifiedPushAlertId(
          environmentId,
          shell.id,
          phase,
          occurrenceIdFor(shell.id, phase, shell, snapshot.waitRequestId, startupNowMs),
        ),
      );
    }
  });

  const expiredStatus = (deviceId: string, session: AuthenticatedSession) => {
    const expired = expiredDevices.get(deviceId);
    return expired !== undefined && expired.subject === session.subject
      ? expired.status
      : UNREGISTERED;
  };

  const register: LocalUnifiedPushService["Service"]["register"] = Effect.fn(
    "LocalUnifiedPushService.register",
  )(function* (session, input) {
    const check = Delivery.validateUnifiedPushEndpoint(input.endpoint, allowedOrigins);
    if (!check.ok) {
      return yield* new UnifiedPushError({
        code: check.code,
        message:
          check.code === "invalid_endpoint"
            ? "The push endpoint is not a valid HTTP(S) URL."
            : "This server does not allow the push endpoint.",
      });
    }
    return yield* inRegistry((registry) =>
      Effect.gen(function* () {
        const existing = findDevice(registry, input.deviceId);
        if (existing !== undefined && !owns(existing, session)) {
          return yield* new UnifiedPushError({
            code: "unauthorized",
            message: "This device is registered to another account.",
          });
        }
        if (
          existing === undefined &&
          registry.devices.length >= Delivery.UNIFIED_PUSH_MAX_DEVICES
        ) {
          return yield* new UnifiedPushError({
            code: "registration_limit",
            message: "Too many devices are registered.",
          });
        }
        const freshStatus = {
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastError: null,
          lastHttpStatus: null,
        } as const;
        let record: RegistryDevice;
        if (existing === undefined) {
          record = {
            deviceId: input.deviceId,
            endpoint: input.endpoint,
            secret: input.secret,
            sessionId: session.sessionId,
            subject: session.subject,
            registeredAt: DateTime.formatIso(yield* DateTime.now),
            generation: yield* newGeneration,
            ...freshStatus,
          };
        } else if (existing.endpoint !== input.endpoint || existing.secret !== input.secret) {
          record = {
            ...existing,
            endpoint: input.endpoint,
            secret: input.secret,
            sessionId: session.sessionId,
            generation: yield* newGeneration,
            ...freshStatus,
          };
        } else if (existing.sessionId !== session.sessionId) {
          record = {
            ...existing,
            sessionId: session.sessionId,
            generation: yield* newGeneration,
          };
        } else {
          record = existing;
        }
        yield* saveRegistry(upsertDevice(registry, record));
        expiredDevices.delete(input.deviceId);
        return toStatus(record);
      }),
    );
  });

  const unregister: LocalUnifiedPushService["Service"]["unregister"] = Effect.fn(
    "LocalUnifiedPushService.unregister",
  )(function* (session, input) {
    yield* inRegistry((registry) => {
      const record = findDevice(registry, input.deviceId);
      if (record === undefined || !owns(record, session)) return Effect.void;
      return saveRegistry({
        version: 1,
        devices: registry.devices.filter((device) => device.deviceId !== input.deviceId),
      });
    });
    expiredDevices.delete(input.deviceId);
    return UNREGISTERED;
  });

  const status: LocalUnifiedPushService["Service"]["status"] = Effect.fn(
    "LocalUnifiedPushService.status",
  )(function* (session, input) {
    return yield* inRegistry((registry) => {
      const record = findDevice(registry, input.deviceId);
      if (record === undefined) return Effect.succeed(expiredStatus(input.deviceId, session));
      return Effect.succeed(owns(record, session) ? toStatus(record) : UNREGISTERED);
    });
  });

  const test: LocalUnifiedPushService["Service"]["test"] = Effect.fn(
    "LocalUnifiedPushService.test",
  )(function* (session, input) {
    const record = yield* inRegistry((registry) =>
      Effect.gen(function* () {
        const found = findDevice(registry, input.deviceId);
        if (found === undefined || !owns(found, session)) {
          return yield* new UnifiedPushError({
            code: "not_registered",
            message: "This device has no push registration.",
          });
        }
        if (found.sessionId === session.sessionId) return found;
        const rebound = {
          ...found,
          sessionId: session.sessionId,
          generation: yield* newGeneration,
        };
        yield* saveRegistry(upsertDevice(registry, rebound));
        return rebound;
      }),
    );
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const attempt = yield* deliverySlots.withPermits(1)(
      deliver(
        record,
        Delivery.buildUnifiedPushTest({
          deviceId: record.deviceId,
          environmentId,
          nonceHex: Hex.encode(yield* random.randomBytes(32)),
          updatedAtMs: yield* Clock.currentTimeMillis,
        }),
        false,
      ),
    );
    if (attempt.sent) return yield* settle(record, attempt.outcome);
    if (attempt.reason === "registration") {
      return yield* new UnifiedPushError({
        code: "not_registered",
        message: "This device has no push registration.",
      });
    }
    return yield* settle(record, Delivery.UNIFIED_PUSH_NETWORK_FAILURE);
  });

  const drain: LocalUnifiedPushService["Service"]["drain"] = Effect.gen(function* () {
    while (true) {
      yield* worker.drain;
      const waiting = [...pendingBatches];
      if (waiting.length === 0) return;
      yield* Effect.forEach(waiting, (done) => Deferred.await(done), { discard: true });
    }
  });

  const start: LocalUnifiedPushService["Service"]["start"] = Effect.fn(
    "LocalUnifiedPushService.start",
  )(function* () {
    startedAt = (yield* DateTime.now).epochMilliseconds;
    const isForegroundItem = makeForegroundWorkTracker();
    yield* forkParked(
      Stream.runForEach(
        threads.streamReactorEvents("withTurnItems"),
        (event: OrchestrationV2DomainEvent) =>
          shouldPublishAgentAwarenessEvent(event, isForegroundItem(event))
            ? enqueueThread(event.threadId)
            : Effect.void,
      ),
    );
    yield* loadRegistry.pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "unified push registrations are unreadable; push stays off until the store is repaired",
        ),
      ),
    );
    yield* buildBaseline.pipe(
      Effect.catchCause(() =>
        Effect.logWarning(
          "unified push baseline failed; waits that predate startup may be announced",
        ),
      ),
      Effect.andThen(Deferred.succeed(baselineReady, undefined)),
      Effect.asVoid,
      forkParked,
    );
  });

  return LocalUnifiedPushService.of({
    register,
    unregister,
    status,
    test,
    drain,
    start,
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const sessions = yield* SessionStore.SessionStore;
  return yield* makeWithSource({ threads, projects, sessions });
});

export const layer = Layer.effect(LocalUnifiedPushService, make);
