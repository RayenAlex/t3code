import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UnifiedPushError } from "@t3tools/contracts/rpc";
import {
  androidAgentActivityData,
  makeAgentActivityAggregateState,
} from "@t3tools/shared/agentAwareness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Mac from "effect/crypto/Mac";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Delivery from "./unifiedPushDelivery.ts";
import * as LocalUnifiedPushService from "./LocalUnifiedPushService.ts";

const THREAD_ID = ThreadId.make("up-thread");
const CHILD_THREAD_ID = ThreadId.make("up-child-thread");
const OLD_DONE_ID = ThreadId.make("up-old-done");
const OLD_WAITING_ID = ThreadId.make("up-old-waiting");
const SECOND_PARENT_ID = ThreadId.make("up-second-parent");
const SECOND_CHILD_ID = ThreadId.make("up-second-child");
const PROJECT_ID = ProjectId.make("up-project");
const ENVIRONMENT_ID = EnvironmentId.make("up-test-environment");
const DEVICE_ID = "0123456789abcdef0123456789abcdef";
const SECRET_HEX = Array.from({ length: 32 }, (_, index) =>
  index.toString(16).padStart(2, "0"),
).join("");
const ROTATED_SECRET_HEX = "ff".repeat(32);
const LAN_ENDPOINT = "http://192.168.1.50:8080/up/xxx?token=a%2Fb";
const ROTATED_ENDPOINT = "https://ntfy.example.test/up/yyy";
const NOW = "2026-12-27T12:00:00.000Z";
const PAST = "1969-01-01T00:00:00.000Z";
const FUTURE = "2100-01-01T00:00:00.000Z";
const VECTOR_UPDATED_AT_MS = 1766904000000;
const BEFORE_START = "2026-12-27T11:00:00.000Z";
const AFTER_START = "2026-12-27T12:00:01.000Z";
const STARTED_AT_MS = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));

const VECTOR_TEST_INNER_JSON =
  '{"t3_kind":"agent_activity","device_id":"0123456789abcdef0123456789abcdef","environment_id":"up-test-environment","alert_id":"60e05bd1b195af2f94112fa7197a5c88289058840ce7c6df9693756bc6250f55","alert_group":"005d1d61a2507f46bf134fe66c6e1ea6c7b92bafedb8af6464f6b16c5715b17f","alert_title":"T3 Code 测试通知","alert_body":"UnifiedPush 已成功送达","alert_path":"/","updated_at":"1766904000000","test":"1"}';
const VECTOR_TEST_PAYLOAD =
  "eyJ0M19raW5kIjoiYWdlbnRfYWN0aXZpdHkiLCJkZXZpY2VfaWQiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsImVudmlyb25tZW50X2lkIjoidXAtdGVzdC1lbnZpcm9ubWVudCIsImFsZXJ0X2lkIjoiNjBlMDViZDFiMTk1YWYyZjk0MTEyZmE3MTk3YTVjODgyODkwNTg4NDBjZTdjNmRmOTY5Mzc1NmJjNjI1MGY1NSIsImFsZXJ0X2dyb3VwIjoiMDA1ZDFkNjFhMjUwN2Y0NmJmMTM0ZmU2NmM2ZTFlYTZjN2I5MmJhZmVkYjhhZjY0NjRmNmIxNmM1NzE1YjE3ZiIsImFsZXJ0X3RpdGxlIjoiVDMgQ29kZSDmtYvor5XpgJrnn6UiLCJhbGVydF9ib2R5IjoiVW5pZmllZFB1c2gg5bey5oiQ5Yqf6YCB6L6-IiwiYWxlcnRfcGF0aCI6Ii8iLCJ1cGRhdGVkX2F0IjoiMTc2NjkwNDAwMDAwMCIsInRlc3QiOiIxIn0";
const VECTOR_TEST_SIGNATURE = "b137cfb7a5933da454502e59918244ab9d477aae17d5759276dee56c21b344bf";
const VECTOR_ALERT_INNER_JSON =
  '{"t3_kind":"agent_activity","device_id":"0123456789abcdef0123456789abcdef","environment_id":"up-test-environment","alert_id":"d23e770c8d9a38e06125609298d42b7c2e2df3d7c1617c43edb74349021197c0","alert_group":"747791c74c7156618bb34a27fec2f93851ae318c620055655fb2eb7312b0ac94","alert_title":"任务已完成","alert_body":"Project · Thread","alert_path":"/threads/up-test-environment/up-thread","updated_at":"1766904000000"}';
const VECTOR_ALERT_PAYLOAD =
  "eyJ0M19raW5kIjoiYWdlbnRfYWN0aXZpdHkiLCJkZXZpY2VfaWQiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsImVudmlyb25tZW50X2lkIjoidXAtdGVzdC1lbnZpcm9ubWVudCIsImFsZXJ0X2lkIjoiZDIzZTc3MGM4ZDlhMzhlMDYxMjU2MDkyOThkNDJiN2MyZTJkZjNkN2MxNjE3YzQzZWRiNzQzNDkwMjExOTdjMCIsImFsZXJ0X2dyb3VwIjoiNzQ3NzkxYzc0YzcxNTY2MThiYjM0YTI3ZmVjMmY5Mzg1MWFlMzE4YzYyMDA1NTY1NWZiMmViNzMxMmIwYWM5NCIsImFsZXJ0X3RpdGxlIjoi5Lu75Yqh5bey5a6M5oiQIiwiYWxlcnRfYm9keSI6IlByb2plY3QgwrcgVGhyZWFkIiwiYWxlcnRfcGF0aCI6Ii90aHJlYWRzL3VwLXRlc3QtZW52aXJvbm1lbnQvdXAtdGhyZWFkIiwidXBkYXRlZF9hdCI6IjE3NjY5MDQwMDAwMDAifQ";
const VECTOR_ALERT_SIGNATURE = "84141a47cd992008dd36def78bd5d9a6738ea4fb1a761ad1db1733d1e1a07c83";

const UNREGISTERED = {
  registered: false,
  registeredAt: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastHttpStatus: null,
  liveUpdates: false,
} as const;

const session = (subject: string, sessionId: string): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(sessionId),
  subject,
  method: "bearer-access-token",
  scopes: [],
});
const SESSION = session("user-a", "up-session-a");
const OTHER_SESSION = session("user-b", "up-session-b");
const device = { deviceId: DEVICE_ID };
const registration = { deviceId: DEVICE_ID, endpoint: LAN_ENDPOINT, secret: SECRET_HEX };
const cardRegistration = { ...registration, liveUpdates: true };

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const completed = (runId: string, completedAt = FUTURE, id: ThreadId = THREAD_ID) =>
  shell({
    id,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    status: "completed",
    latestRunId: RunId.make(runId),
    latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
  });

const waitingOn = (
  requestId: string,
  kind: "command" | "user_input",
  id: ThreadId = THREAD_ID,
  createdAt: string = AFTER_START,
) =>
  shell({
    id,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(requestId),
      kind,
      createdAt: DateTime.makeUnsafe(createdAt),
    },
  });

const backgroundWait = (needsUserActionAt: string | undefined) =>
  shell({
    pendingBackgroundTasks: [
      { taskId: "sign-in", kind: "command", needsUserAction: true, needsUserActionAt },
    ],
  });

const waitingChildOf = (
  parentId: ThreadId,
  requestId: string,
  createdAt: string,
  childId: ThreadId,
) =>
  shell({
    id: childId,
    title: "Child",
    lineage: {
      rootThreadId: parentId,
      parentThreadId: parentId,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(requestId),
      kind: "command",
      createdAt: DateTime.makeUnsafe(createdAt),
    },
  });

function runUpdated(
  threadId: ThreadId,
  runId: string,
  status: "running" | "completed" | "failed",
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event:${threadId}:${runId}:${status}`),
    type: "run.updated",
    threadId,
    runId: RunId.make(runId),
    occurredAt: now,
    payload: {
      id: RunId.make(runId),
      threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "running" ? null : now,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

interface FetchCall {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
  readonly redirect: string | undefined;
  readonly attempt: number;
}

const decodeOuter = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ up: Schema.String, payload: Schema.String, signature: Schema.String }),
  ),
);
const decodeInner = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      t3_kind: Schema.String,
      device_id: Schema.String,
      environment_id: Schema.String,
      alert_id: Schema.String,
      alert_group: Schema.String,
      alert_title: Schema.String,
      alert_body: Schema.String,
      alert_path: Schema.String,
      updated_at: Schema.String,
      test: Schema.optional(Schema.String),
    }),
  ),
);
const decodeFields = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const decodeCall = (call: FetchCall) => {
  const outer = decodeOuter(call.body);
  return {
    outer,
    inner: decodeInner(Buffer.from(outer.payload, "base64url").toString("utf8")),
  };
};

/** Every field of a pushed message, alert or card. */
const fieldsOf = (call: FetchCall) =>
  decodeFields(Buffer.from(decodeOuter(call.body).payload, "base64url").toString("utf8"));
/** The pushes that alert; the others only repaint or clear the Live Update card. */
const alerts = (calls: ReadonlyArray<FetchCall>) =>
  calls.filter((call) => fieldsOf(call).alert_id !== undefined);
const cards = (calls: ReadonlyArray<FetchCall>) =>
  calls.filter((call) => fieldsOf(call).alert_id === undefined);
const carriesCard = (call: FetchCall) => fieldsOf(call).active !== undefined;

const decodeStoredRegistry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      devices: Schema.Array(
        Schema.Struct({
          deviceId: Schema.String,
          endpoint: Schema.String,
          secret: Schema.String,
          generation: Schema.String,
          liveUpdates: Schema.optional(Schema.Boolean),
        }),
      ),
    }),
  ),
);

const toHex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

const sha256Hex = (value: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).pipe(
    Effect.map(toHex),
  );

const signatureOf = (secretHex: string, payload: string) =>
  Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(secretHex, "hex"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return toHex(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`t3-up-v1.${payload}`)),
    );
  });

interface TestServiceOptions {
  readonly respond?: (call: FetchCall) => Response | Promise<Response>;
  readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
  readonly startupThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
  readonly allowedOrigins?: string;
  readonly verifyActive?: SessionStore.SessionStore["Service"]["verifyActive"];
  readonly beforeBaselineRead?: Effect.Effect<void>;
}

const makeTestService = Effect.fnUntraced(function* (options: TestServiceOptions = {}) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3code-unified-push-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const layerConfig = Layer.succeedContext(configContext);
  const secrets =
    options.sharedSecrets ??
    (yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform)),
      ),
    ));
  const shells = yield* Ref.make<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(
    new Map((options.startupThreads ?? []).map((thread) => [thread.id, thread])),
  );
  const setShell = (next: OrchestrationV2ThreadShell) =>
    Ref.update(shells, (map) => new Map(map).set(next.id, next));
  const calls: FetchCall[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a byte body"));
      }
      const call: FetchCall = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: typeof body === "string" ? body : new TextDecoder().decode(body),
        redirect: init?.redirect,
        attempt: calls.length + 1,
      };
      calls.push(call);
      try {
        return Promise.resolve(options.respond?.(call) ?? new Response(null, { status: 200 }));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const project: Project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
  const threads: LocalUnifiedPushService.UnifiedPushSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? (options.beforeBaselineRead ?? Effect.void).pipe(
            Effect.andThen(Effect.sync(() => ({ threads: options.startupThreads ?? [] }))),
          )
        : Ref.get(shells).pipe(
            Effect.map((map) => map.get(threadId) ?? null),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    streamReactorEvents: () => options.domainEvents ?? Stream.empty,
  };
  const projects: LocalUnifiedPushService.UnifiedPushSource["projects"] = {
    snapshot: Effect.sync(() => ({ projects: [project], updatedAt: NOW })),
    getById: (projectId) =>
      Effect.succeed(projectId === PROJECT_ID ? Option.some(project) : Option.none()),
  };
  const service = yield* LocalUnifiedPushService.makeWithSource({
    threads,
    projects,
    sessions: { verifyActive: options.verifyActive ?? (() => Effect.void) },
  }).pipe(
    Effect.provide(
      Layer.succeed(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
        }),
      ).pipe(
        Layer.provideMerge(Layer.succeed(ServerSecretStore.ServerSecretStore, secrets)),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(
      HostProcess.Environment,
      options.allowedOrigins === undefined
        ? {}
        : { [Delivery.UNIFIED_PUSH_ALLOWED_ORIGINS_ENV]: options.allowedOrigins },
    ),
    Effect.provide(layerPlatform),
  );
  return { service, secrets, calls, setShell };
});

const storedRegistry = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets
    .get(LocalUnifiedPushService.UNIFIED_PUSH_DEVICES_SECRET)
    .pipe(
      Effect.flatMap((stored) =>
        Option.isNone(stored)
          ? Effect.succeed(null)
          : Effect.sync(() => decodeStoredRegistry(new TextDecoder().decode(stored.value))),
      ),
    );

const pausingSessionStore = (pauseAt: number) => {
  let checks = 0;
  let paused = () => {};
  const pauseReached = new Promise<void>((resolve) => {
    paused = resolve;
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const verifyActive: SessionStore.SessionStore["Service"]["verifyActive"] = () => {
    checks += 1;
    if (checks !== pauseAt) return Effect.void;
    paused();
    return Effect.promise(() => released);
  };
  return { verifyActive, pauseReached, release };
};

const makeEventHarness = (options: Omit<TestServiceOptions, "domainEvents"> = {}) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const pulls = yield* Queue.unbounded<void>();
    const fixture = yield* makeTestService({
      ...options,
      domainEvents: Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
      ),
    });
    yield* fixture.service.start();
    yield* Queue.take(pulls);
    const emit = (event: OrchestrationV2DomainEvent) =>
      Queue.offer(events, event).pipe(Effect.andThen(Queue.take(pulls)));
    return { ...fixture, emit };
  });

describe("unified push protocol", () => {
  it.effect("signs the published test vector", () =>
    Effect.gen(function* () {
      const mac = yield* Mac.Mac.pipe(Effect.provide(NodeCrypto.layer));
      const testMessage = Delivery.buildUnifiedPushTest({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        nonceHex: "00".repeat(32),
        updatedAtMs: VECTOR_UPDATED_AT_MS,
      });
      const testPayload = Delivery.encodeUnifiedPushPayload(testMessage);
      const testSignature = yield* Delivery.signUnifiedPushPayload(mac, SECRET_HEX, testPayload);
      const alertMessage = Delivery.buildUnifiedPushAlert({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        phase: "completed",
        occurrenceId: "run:1",
        projectTitle: "Project",
        threadTitle: "Thread",
        updatedAtMs: VECTOR_UPDATED_AT_MS,
      });
      const alertPayload = Delivery.encodeUnifiedPushPayload(alertMessage);
      const alertSignature = yield* Delivery.signUnifiedPushPayload(mac, SECRET_HEX, alertPayload);

      assert.equal(JSON.stringify(testMessage), VECTOR_TEST_INNER_JSON);
      assert.equal(testPayload, VECTOR_TEST_PAYLOAD);
      assert.equal(testSignature, VECTOR_TEST_SIGNATURE);
      assert.equal(JSON.stringify(alertMessage), VECTOR_ALERT_INNER_JSON);
      assert.equal(alertPayload, VECTOR_ALERT_PAYLOAD);
      assert.equal(alertSignature, VECTOR_ALERT_SIGNATURE);

      assert.equal(testSignature, yield* signatureOf(SECRET_HEX, testPayload));
      assert.equal(alertSignature, yield* signatureOf(SECRET_HEX, alertPayload));
      assert.notInclude(testPayload, "=");
      assert.equal(Buffer.from(testPayload, "base64url").toString("utf8"), VECTOR_TEST_INNER_JSON);
      assert.notInclude(
        new TextDecoder().decode(Delivery.encodeUnifiedPushBody(testPayload, testSignature)),
        SECRET_HEX,
      );
    }),
  );

  it.effect("derives alert identities from the thread and occurrence", () =>
    Effect.gen(function* () {
      const message = Delivery.buildUnifiedPushAlert({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        phase: "waiting_for_approval",
        occurrenceId: "request-1",
        projectTitle: "Project",
        threadTitle: "Thread",
        updatedAtMs: 1,
      });
      assert.equal(
        message.alert_id,
        yield* sha256Hex(
          JSON.stringify([
            "t3-up-v1",
            ENVIRONMENT_ID,
            THREAD_ID,
            "waiting_for_approval",
            "request-1",
          ]),
        ),
      );
      assert.equal(
        message.alert_group,
        yield* sha256Hex(JSON.stringify(["t3-up-thread-v1", ENVIRONMENT_ID, THREAD_ID])),
      );
      assert.equal(message.alert_title, "需要你的审批");
      assert.equal(message.alert_body, "Project · Thread");
      assert.equal(message.alert_path, `/threads/${ENVIRONMENT_ID}/${THREAD_ID}`);
      assert.equal(message.updated_at, "1");
      assert.isUndefined(message.test);
      assert.equal(
        Delivery.buildUnifiedPushAlert({
          deviceId: DEVICE_ID,
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          phase: "waiting_for_input",
          occurrenceId: "request-2",
          projectTitle: "P",
          threadTitle: "",
          updatedAtMs: 1,
        }).alert_body,
        "P · 未命名会话",
      );
    }),
  );

  it.effect("strips control characters and keeps the body within the wire limit", () =>
    Effect.sync(() => {
      const message = Delivery.buildUnifiedPushAlert({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        phase: "failed",
        occurrenceId: "run:1",
        projectTitle: "Proj\u0007ect\tX",
        threadTitle: "line one\nline two",
        updatedAtMs: 1,
      });
      assert.equal(message.alert_title, "任务执行失败");
      assert.equal(message.alert_body, "Project X · line one line two");

      const long = Delivery.buildUnifiedPushAlert({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        phase: "completed",
        occurrenceId: "run:1",
        projectTitle: "项目",
        threadTitle: "长".repeat(2000),
        updatedAtMs: 1,
      });
      assert.isAtMost([...long.alert_body].length, Delivery.UNIFIED_PUSH_BODY_MAX_LENGTH);
      const body = Delivery.encodeUnifiedPushBody(
        Delivery.encodeUnifiedPushPayload(long),
        "0".repeat(64),
      );
      assert.isAtMost(body.byteLength, Delivery.UNIFIED_PUSH_MAX_BODY_BYTES);
      assert.isTrue(body.byteLength > 3000);
    }),
  );

  it.effect("fits an alert and a five-row card within the signed body budget", () =>
    Effect.sync(() => {
      const row = (
        index: number,
        phase: RelayAgentActivityState["phase"],
      ): RelayAgentActivityState => ({
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make(`budget-${index}`),
        projectTitle: "项目".repeat(60),
        threadTitle: "长".repeat(120),
        phase,
        headline: "Agent is working",
        modelTitle: "模型".repeat(60),
        updatedAt: NOW,
        deepLink: `/threads/${ENVIRONMENT_ID}/budget-${index}`,
      });
      const activity = androidAgentActivityData(
        makeAgentActivityAggregateState({
          activeStates: [
            row(0, "waiting_for_approval"),
            row(1, "waiting_for_input"),
            row(2, "running"),
            row(3, "starting"),
            row(4, "running"),
          ],
          terminalState: null,
          nowMs: STARTED_AT_MS,
        }),
      );
      const alert = Delivery.buildUnifiedPushAlert({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        phase: "waiting_for_approval",
        occurrenceId: "request-1",
        projectTitle: "项目".repeat(60),
        threadTitle: "长".repeat(120),
        updatedAtMs: STARTED_AT_MS,
      });
      const bytesOf = (message: Delivery.UnifiedPushMessage) =>
        Delivery.encodeUnifiedPushBody(Delivery.encodeUnifiedPushPayload(message), "0".repeat(64))
          .byteLength;
      const card = Delivery.buildUnifiedPushActivity({
        deviceId: DEVICE_ID,
        environmentId: ENVIRONMENT_ID,
        updatedAtMs: STARTED_AT_MS,
        activity,
      });
      assert.isAtMost(bytesOf(alert), Delivery.UNIFIED_PUSH_MAX_BODY_BYTES);
      assert.isAtMost(bytesOf(card), Delivery.UNIFIED_PUSH_MAX_BODY_BYTES);
      const subscriptionId = "d".repeat(32);
      const merged = Delivery.withUnifiedPushActivity(alert, {
        ...activity,
        activity_subscription_id: subscriptionId,
      });
      assert.isAtMost(bytesOf(merged), Delivery.UNIFIED_PUSH_MAX_BODY_BYTES);
      // Only prose gives way: identities, the alert and every row survive.
      assert.equal(merged.alert_id, alert.alert_id);
      assert.equal(merged.alert_title, alert.alert_title);
      assert.equal(merged.alert_path, alert.alert_path);
      const shown = decodeFields(JSON.stringify(activity));
      const mergedFields = decodeFields(JSON.stringify(merged));
      assert.equal(mergedFields.activity_subscription_id, subscriptionId);
      assert.isBelow(mergedFields.activity_line_0!.length, shown.activity_line_0!.length);
      for (const key of Object.keys(shown)) assert.isDefined(mergedFields[key]);
      for (const key of Object.keys(shown).filter((key) => key.startsWith("activity_line_"))) {
        assert.equal(mergedFields[key]?.split("\t").length, 3);
      }
    }),
  );

  it.effect("classifies statuses and bounds retry delays", () =>
    Effect.sync(() => {
      assert.deepEqual(Delivery.classifyUnifiedPushStatus(200, undefined), {
        kind: "delivered",
        httpStatus: 200,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(204, undefined), { kind: "delivered" });
      assert.deepEqual(Delivery.classifyUnifiedPushStatus(302, undefined), {
        kind: "failed",
        code: "http_error",
        httpStatus: 302,
        retryable: false,
        retryAfterMs: null,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(403, undefined), {
        code: "unauthorized",
        retryable: false,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(410, undefined), {
        code: "endpoint_expired",
        retryable: false,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(408, undefined), {
        code: "timeout",
        retryable: true,
      });
      assert.deepEqual(Delivery.classifyUnifiedPushStatus(429, "7"), {
        kind: "failed",
        code: "rate_limited",
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 7_000,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(507, undefined), {
        code: "http_error",
        retryable: true,
      });
      assert.include(Delivery.classifyUnifiedPushStatus(400, undefined), {
        code: "http_error",
        retryable: false,
      });
      assert.equal(Delivery.parseUnifiedPushRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT"), null);
      assert.equal(Delivery.unifiedPushRetryDelayMs(null), 2_000);
      assert.equal(Delivery.unifiedPushRetryDelayMs(500), 2_000);
      assert.equal(Delivery.unifiedPushRetryDelayMs(120_000), 30_000);
      assert.equal(Delivery.unifiedPushRetryDelayMs(5_000), 5_000);
    }),
  );

  it.effect("validates endpoints against the loopback blocklist and origin allowlist", () =>
    Effect.sync(() => {
      const blocked = [
        "http://127.0.0.1:8080/up",
        "http://127.1/up",
        "http://0.0.0.0/up",
        "http://[::1]/up",
        "http://[::]/up",
        "http://[fe80::1]/up",
        "http://169.254.169.254/latest/meta-data",
        "http://localhost/up",
        "http://Localhost.localhost/up",
        "http://[::ffff:127.0.0.1]/up",
      ];
      for (const endpoint of blocked) {
        assert.deepEqual(Delivery.validateUnifiedPushEndpoint(endpoint, null), {
          ok: false,
          code: "endpoint_not_allowed",
        });
      }
      const invalid = [
        "ftp://192.168.1.5/up",
        "file:///etc/passwd",
        "not a url",
        "http://user:pass@ntfy.example.test/up",
        "https://ntfy.example.test/up#fragment",
        "https://ntfy.example.test/a b",
        "",
        "https://ntfy.example.test/" + "x".repeat(2048),
      ];
      for (const endpoint of invalid) {
        assert.deepEqual(Delivery.validateUnifiedPushEndpoint(endpoint, null), {
          ok: false,
          code: "invalid_endpoint",
        });
      }
      const allowed = [
        LAN_ENDPOINT,
        "http://10.0.0.5/up",
        "http://172.16.0.5/up",
        "http://172.31.255.255/up",
        "http://[fd00::1]/up",
        "https://ntfy.example.test/up",
      ];
      for (const endpoint of allowed) {
        assert.deepEqual(Delivery.validateUnifiedPushEndpoint(endpoint, null), { ok: true });
      }
      const origins = Delivery.parseUnifiedPushAllowedOrigins(
        " https://ntfy.example.test , http://192.168.100.100:8080/,, 192.168.1.5",
      );
      assert.deepEqual(origins, ["https://ntfy.example.test", "http://192.168.100.100:8080"]);
      assert.equal(
        Delivery.validateUnifiedPushEndpoint("https://ntfy.example.test/up", origins).ok,
        true,
      );
      assert.deepEqual(Delivery.validateUnifiedPushEndpoint(LAN_ENDPOINT, origins), {
        ok: false,
        code: "endpoint_not_allowed",
      });
      assert.equal(Delivery.parseUnifiedPushAllowedOrigins(""), null);
      assert.equal(Delivery.parseUnifiedPushAllowedOrigins("   "), null);
      assert.equal(Delivery.parseUnifiedPushAllowedOrigins(undefined), null);
      assert.equal(
        Delivery.validateUnifiedPushEndpoint(
          LAN_ENDPOINT,
          Delivery.parseUnifiedPushAllowedOrigins(""),
        ).ok,
        true,
      );
    }),
  );
});

describe("LocalUnifiedPushService registration", () => {
  it.effect("rejects loopback and non-http endpoints and disallowed origins", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeTestService({
        allowedOrigins: "https://ntfy.example.test/",
      });
      const rejected = [
        ["http://127.0.0.1:8080/up", "endpoint_not_allowed"],
        ["http://169.254.169.254/", "endpoint_not_allowed"],
        ["ftp://192.168.1.5/up", "invalid_endpoint"],
        ["https://evil.test/up", "endpoint_not_allowed"],
      ] as const;
      for (const [endpoint, code] of rejected) {
        const error = yield* Effect.flip(service.register(SESSION, { ...registration, endpoint }));
        assert.instanceOf(error, UnifiedPushError);
        assert.equal(error.code, code);
        assert.notInclude(error.message, endpoint);
        assert.notInclude(error.message, SECRET_HEX);
      }
      assert.lengthOf(calls, 0);
      assert.deepEqual(yield* service.status(SESSION, device), UNREGISTERED);

      const open = yield* makeTestService();
      const status = yield* open.service.register(SESSION, registration);
      assert.equal(status.registered, true);
      assert.equal(status.lastError, null);
      assert.isNotNull(status.registeredAt);
      const delivered = yield* open.service.test(SESSION, device);
      assert.equal(delivered.lastHttpStatus, 200);
      assert.equal(delivered.lastError, null);
      assert.lengthOf(open.calls, 1);
      assert.equal(open.calls[0]?.url, LAN_ENDPOINT);
      assert.equal(new URL(open.calls[0]!.url).search, "?token=a%2Fb");
    }),
  );

  it.effect("registers idempotently, rotates the generation and enforces ownership", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* makeTestService();
      const first = yield* service.register(SESSION, registration);
      const again = yield* service.register(SESSION, registration);
      assert.deepEqual(again, first);
      const stored = yield* storedRegistry(secrets);
      assert.lengthOf(stored?.devices ?? [], 1);
      const generation = stored?.devices[0]?.generation;
      assert.match(generation ?? "", /^[a-f0-9]{32}$/);

      const sameAccount = yield* service.register(session("user-a", "up-session-a2"), registration);
      assert.deepEqual(sameAccount, first);
      const sessionGeneration = (yield* storedRegistry(secrets))?.devices[0]?.generation;
      assert.notEqual(sessionGeneration, generation);
      assert.lengthOf((yield* storedRegistry(secrets))?.devices ?? [], 1);

      const rotated = yield* service.register(SESSION, {
        ...registration,
        endpoint: ROTATED_ENDPOINT,
        secret: ROTATED_SECRET_HEX,
      });
      assert.equal(rotated.registeredAt, first.registeredAt);
      assert.notEqual((yield* storedRegistry(secrets))?.devices[0]?.generation, sessionGeneration);

      const takeover = yield* Effect.flip(service.register(OTHER_SESSION, registration));
      assert.include(takeover, { _tag: "UnifiedPushError", code: "unauthorized" });
      assert.deepEqual(yield* service.status(OTHER_SESSION, device), UNREGISTERED);

      yield* Effect.forEach(
        Array.from({ length: Delivery.UNIFIED_PUSH_MAX_DEVICES - 1 }, (_, index) =>
          (index + 1).toString(16).padStart(32, "0"),
        ),
        (deviceId) => service.register(SESSION, { ...registration, deviceId }),
      );
      const limit = yield* Effect.flip(
        service.register(SESSION, { ...registration, deviceId: "f".repeat(32) }),
      );
      assert.include(limit, { _tag: "UnifiedPushError", code: "registration_limit" });
      assert.lengthOf(
        (yield* storedRegistry(secrets))?.devices ?? [],
        Delivery.UNIFIED_PUSH_MAX_DEVICES,
      );
    }),
  );

  it.effect("unregisters idempotently without exposing another account's device", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* makeTestService();
      assert.deepEqual(yield* service.unregister(SESSION, device), UNREGISTERED);

      yield* service.register(SESSION, registration);
      assert.deepEqual(yield* service.status(OTHER_SESSION, device), UNREGISTERED);
      assert.deepEqual(yield* service.unregister(OTHER_SESSION, device), UNREGISTERED);
      assert.lengthOf((yield* storedRegistry(secrets))?.devices ?? [], 1);

      assert.deepEqual(yield* service.unregister(SESSION, device), UNREGISTERED);
      assert.deepEqual(yield* service.status(SESSION, device), UNREGISTERED);
      assert.lengthOf((yield* storedRegistry(secrets))?.devices ?? [], 0);
      assert.deepEqual(yield* service.unregister(SESSION, device), UNREGISTERED);

      const missing = yield* Effect.flip(service.test(SESSION, device));
      assert.include(missing, { _tag: "UnifiedPushError", code: "not_registered" });
    }),
  );

  it.effect("fails closed on an unreadable registry", () =>
    Effect.gen(function* () {
      const { service, secrets, calls } = yield* makeTestService();
      const corruptText = '{"version":1,"devices":[{"deviceId":"oops"}]}';
      yield* secrets.set(
        LocalUnifiedPushService.UNIFIED_PUSH_DEVICES_SECRET,
        new TextEncoder().encode(corruptText),
      );

      const error = yield* Effect.flip(service.register(SESSION, registration));
      assert.include(error, { _tag: "UnifiedPushError", code: "storage_error" });
      assert.include(yield* Effect.flip(service.status(SESSION, device)), {
        code: "storage_error",
      });
      assert.include(yield* Effect.flip(service.test(SESSION, device)), {
        code: "storage_error",
      });
      const storedAfter = yield* secrets.get(LocalUnifiedPushService.UNIFIED_PUSH_DEVICES_SECRET);
      assert.equal(
        Option.isSome(storedAfter) ? new TextDecoder().decode(storedAfter.value) : "",
        corruptText,
      );

      yield* service.start();
      yield* service.drain;
      assert.lengthOf(calls, 0);
    }),
  );
});

describe("LocalUnifiedPushService delivery", () => {
  it.effect("posts HMAC-signed payload without plaintext secret and never follows redirects", () =>
    Effect.gen(function* () {
      let answer = () =>
        new Response(null, { status: 302, headers: { location: "https://evil.test/" } });
      const { service, calls } = yield* makeTestService({ respond: () => answer() });
      yield* service.register(SESSION, registration);
      const redirected = yield* service.test(SESSION, device);
      assert.lengthOf(calls, 1);
      assert.equal(calls[0]?.redirect, "manual");
      assert.equal(redirected.registered, true);
      assert.equal(redirected.lastError, "http_error");
      assert.equal(redirected.lastHttpStatus, 302);

      answer = () => new Response(null, { status: 200 });
      const delivered = yield* service.test(SESSION, device);
      assert.lengthOf(calls, 2);
      const call = calls[1]!;
      assert.equal(call.url, LAN_ENDPOINT);
      assert.equal(call.redirect, "manual");
      assert.deepEqual([...call.headers.keys()].sort(), [
        "content-type",
        "user-agent",
        "x-unifiedpush",
      ]);
      assert.equal(call.headers.get("content-type"), "application/octet-stream");
      assert.equal(call.headers.get("user-agent"), "T3-Code-UnifiedPush/1");
      assert.equal(call.headers.get("x-unifiedpush"), "1");
      assert.equal(call.headers.get("authorization"), null);
      assert.equal(call.headers.get("cookie"), null);
      assert.equal(call.headers.get("title"), null);

      const { outer, inner } = decodeCall(call);
      assert.equal(outer.up, "1");
      assert.match(outer.payload, /^[A-Za-z0-9_-]+$/);
      assert.match(outer.signature, /^[a-f0-9]{64}$/);
      assert.equal(outer.signature, yield* signatureOf(SECRET_HEX, outer.payload));
      assert.notInclude(call.body, SECRET_HEX);
      assert.equal(inner.t3_kind, "agent_activity");
      assert.equal(inner.device_id, DEVICE_ID);
      assert.equal(inner.environment_id, ENVIRONMENT_ID);
      assert.match(inner.alert_id, /^[a-f0-9]{64}$/);
      assert.equal(
        inner.alert_group,
        yield* sha256Hex(JSON.stringify(["t3-up-thread-v1", ENVIRONMENT_ID, "test"])),
      );
      assert.equal(inner.alert_title, "T3 Code 测试通知");
      assert.equal(inner.alert_body, "UnifiedPush 已成功送达");
      assert.equal(inner.alert_path, "/");
      assert.match(inner.updated_at, /^\d+$/);
      assert.equal(inner.test, "1");
      assert.equal(delivered.registered, true);
      assert.equal(delivered.lastError, null);
      assert.equal(delivered.lastHttpStatus, 200);
      assert.equal(delivered.lastAttemptAt, delivered.lastSuccessAt);
    }),
  );

  it.effect.each([
    { label: "403", status: 403, code: "unauthorized" },
    { label: "507", status: 507, code: "http_error" },
  ] as const)("keeps the registration after a $label and records $code", ({ status, code }) =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeTestService({
        respond: () => new Response(null, { status }),
      });
      yield* service.register(SESSION, registration);
      const result = yield* service.test(SESSION, device);
      assert.lengthOf(calls, 1);
      assert.equal(result.registered, true);
      assert.equal(result.lastError, code);
      assert.equal(result.lastHttpStatus, status);
      assert.equal(result.lastSuccessAt, null);
      assert.isNotNull(result.lastAttemptAt);
      assert.equal((yield* service.status(SESSION, device)).registered, true);
    }),
  );

  it.effect("records a transport failure as a network error", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeTestService({
        respond: () => {
          throw new TypeError("fetch failed");
        },
      });
      yield* service.register(SESSION, registration);
      const result = yield* service.test(SESSION, device);
      assert.lengthOf(calls, 1);
      assert.equal(result.registered, true);
      assert.equal(result.lastError, "network_error");
      assert.equal(result.lastHttpStatus, null);
    }),
  );

  it.effect("times out a silent endpoint after ten seconds", () =>
    Effect.gen(function* () {
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { service, calls } = yield* makeTestService({
        respond: () => {
          reached();
          return new Promise<Response>(() => {});
        },
      });
      yield* service.register(SESSION, registration);
      const fiber = yield* service.test(SESSION, device).pipe(Effect.forkScoped);
      yield* Effect.promise(() => held);
      yield* TestClock.adjust("9 seconds");
      assert.equal((yield* service.status(SESSION, device)).lastAttemptAt, null);
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(fiber);
      assert.lengthOf(calls, 1);
      assert.equal(result.registered, true);
      assert.equal(result.lastError, "timeout");
      assert.equal(result.lastHttpStatus, null);
    }),
  );

  it.effect("test endpoint does not retry on 500", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeTestService({
        respond: () => new Response(null, { status: 500 }),
      });
      yield* service.register(SESSION, registration);
      const result = yield* service.test(SESSION, device);
      yield* TestClock.adjust("1 minute");
      yield* service.drain;
      assert.lengthOf(calls, 1);
      assert.equal(result.registered, true);
      assert.equal(result.lastError, "http_error");
      assert.equal(result.lastHttpStatus, 500);
      assert.equal(result.lastSuccessAt, null);
      assert.isNotNull(result.lastAttemptAt);
    }),
  );

  it.effect.each([410, 404] as const)("removes an endpoint that answers %i", (status) =>
    Effect.gen(function* () {
      const { service, secrets, calls } = yield* makeTestService({
        respond: () => new Response(null, { status }),
      });
      yield* service.register(SESSION, registration);
      const result = yield* service.test(SESSION, device);
      assert.equal(result.registered, false);
      assert.equal(result.registeredAt, null);
      assert.equal(result.lastError, "endpoint_expired");
      assert.equal(result.lastHttpStatus, status);
      assert.lengthOf((yield* storedRegistry(secrets))?.devices ?? [], 0);
      const remembered = yield* service.status(SESSION, device);
      assert.equal(remembered.registered, false);
      assert.equal(remembered.lastError, "endpoint_expired");
      assert.equal(remembered.lastHttpStatus, status);

      yield* service.register(SESSION, registration);
      assert.equal((yield* service.status(SESSION, device)).lastError, null);
      assert.equal((yield* service.test(SESSION, device)).lastHttpStatus, status);
      assert.lengthOf(calls, 2);
    }),
  );

  it.effect("does not remove a rotated endpoint after an old 410", () =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { service, secrets, calls } = yield* makeTestService({
        respond: (call) => {
          if (call.attempt !== 1) return new Response(null, { status: 200 });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* service.register(SESSION, registration);
      const stale = yield* Effect.forkScoped(service.test(SESSION, device));
      yield* Effect.promise(() => held);
      yield* service.register(SESSION, {
        ...registration,
        endpoint: ROTATED_ENDPOINT,
        secret: ROTATED_SECRET_HEX,
      });
      answer(new Response(null, { status: 410 }));
      const staleResult = yield* Fiber.join(stale);
      assert.equal(staleResult.registered, false);
      assert.equal(staleResult.lastError, "endpoint_expired");

      const devices = (yield* storedRegistry(secrets))?.devices ?? [];
      assert.lengthOf(devices, 1);
      assert.equal(devices[0]?.endpoint, ROTATED_ENDPOINT);
      const current = yield* service.status(SESSION, device);
      assert.equal(current.registered, true);
      assert.equal(current.lastError, null);
      const rotated = yield* service.test(SESSION, device);
      assert.equal(rotated.lastHttpStatus, 200);
      assert.equal(calls.at(-1)?.url, ROTATED_ENDPOINT);
      const { outer } = decodeCall(calls.at(-1)!);
      assert.equal(outer.signature, yield* signatureOf(ROTATED_SECRET_HEX, outer.payload));
    }),
  );

  it.effect("persists registrations across service recreation", () =>
    Effect.gen(function* () {
      const sharedConfig = yield* Layer.build(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-unified-push-restart-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      );
      const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(Layer.succeedContext(sharedConfig)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const before = yield* makeTestService({ sharedSecrets: secrets });
      const registered = yield* before.service.register(SESSION, registration);
      const tested = yield* before.service.test(SESSION, device);
      assert.equal(tested.lastHttpStatus, 200);

      const after = yield* makeTestService({ sharedSecrets: secrets });
      const status = yield* after.service.status(SESSION, device);
      assert.equal(status.registered, true);
      assert.equal(status.registeredAt, registered.registeredAt);
      assert.equal(status.lastSuccessAt, tested.lastSuccessAt);
      assert.equal((yield* after.service.test(SESSION, device)).lastError, null);
      assert.lengthOf(after.calls, 1);
    }),
  );
});

describe("LocalUnifiedPushService events", () => {
  it.effect("does not re-announce work that predates startup or registration", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        startupThreads: [
          completed("run:old", PAST, OLD_DONE_ID),
          waitingOn("request-old", "command", OLD_WAITING_ID, BEFORE_START),
          shell(),
        ],
      });
      yield* service.drain;
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(OLD_DONE_ID, "run:old", "completed", now));
      yield* emit(runUpdated(OLD_WAITING_ID, "run:old", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);

      yield* setShell(completed("run:old", PAST, OLD_DONE_ID));
      yield* emit(runUpdated(OLD_DONE_ID, "run:old", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);
      yield* setShell(waitingOn("request-old", "command", OLD_WAITING_ID, BEFORE_START));
      yield* emit(runUpdated(OLD_WAITING_ID, "run:old", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);

      // A device that opts into Live Updates is shown live work from before startup without an alert.
      yield* service.register(SESSION, cardRegistration);
      yield* service.drain;
      assert.lengthOf(alerts(calls), 0);
      assert.lengthOf(calls, 1);
      const shown = fieldsOf(calls[0]!);
      assert.equal(shown.active, "true");
      assert.deepEqual(
        [shown.activity_line_0, shown.activity_line_1].sort(),
        ["Approval\tThread\tProject", "Working\tThread\tProject"].sort(),
      );
      assert.isUndefined(shown.activity_line_2);
    }),
  );

  it.effect("announces a completion once and each later run separately", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(THREAD_ID, "run:1", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);

      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      const first = decodeCall(calls[0]!);
      assert.equal(first.outer.signature, yield* signatureOf(SECRET_HEX, first.outer.payload));
      assert.equal(first.inner.t3_kind, "agent_activity");
      assert.equal(first.inner.alert_title, "任务已完成");
      assert.equal(first.inner.alert_body, "Project · Thread");
      assert.equal(first.inner.alert_path, `/threads/${ENVIRONMENT_ID}/${THREAD_ID}`);
      assert.equal(
        first.inner.alert_id,
        yield* sha256Hex(
          JSON.stringify(["t3-up-v1", ENVIRONMENT_ID, THREAD_ID, "completed", "run:1"]),
        ),
      );
      assert.equal(
        first.inner.alert_group,
        yield* sha256Hex(JSON.stringify(["t3-up-thread-v1", ENVIRONMENT_ID, THREAD_ID])),
      );
      assert.equal(first.inner.device_id, DEVICE_ID);
      assert.equal(first.inner.environment_id, ENVIRONMENT_ID);
      assert.equal(first.inner.updated_at, String(DateTime.toEpochMillis(now)));
      assert.isUndefined(first.inner.test);
      assert.isUndefined(fieldsOf(calls[0]!).active);
      assert.equal(calls[0]?.url, LAN_ENDPOINT);

      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      const status = yield* service.status(SESSION, device);
      assert.equal(status.lastError, null);
      assert.equal(status.lastHttpStatus, 200);
      assert.equal(status.lastAttemptAt, status.lastSuccessAt);

      yield* setShell(completed("run:2"));
      yield* emit(runUpdated(THREAD_ID, "run:2", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 2);
      assert.equal(
        decodeCall(calls[1]!).inner.alert_id,
        yield* sha256Hex(
          JSON.stringify(["t3-up-v1", ENVIRONMENT_ID, THREAD_ID, "completed", "run:2"]),
        ),
      );
    }),
  );

  it.effect("announces each wait request once", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* service.register(SESSION, registration);

      yield* setShell(waitingOn("request-a", "command"));
      yield* emit(runUpdated(THREAD_ID, "run:wait", "running", now));
      yield* emit(runUpdated(THREAD_ID, "run:wait", "running", now));
      yield* service.drain;
      yield* emit(runUpdated(THREAD_ID, "run:wait", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      const first = decodeCall(calls[0]!);
      assert.equal(first.inner.alert_title, "需要你的审批");
      assert.equal(
        first.inner.alert_id,
        yield* sha256Hex(
          JSON.stringify([
            "t3-up-v1",
            ENVIRONMENT_ID,
            THREAD_ID,
            "waiting_for_approval",
            "request-a",
          ]),
        ),
      );

      yield* setShell(waitingOn("request-b", "user_input"));
      yield* emit(runUpdated(THREAD_ID, "run:wait", "running", now));
      yield* service.drain;
      yield* emit(runUpdated(THREAD_ID, "run:wait", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 2);
      const second = decodeCall(calls[1]!);
      assert.equal(second.inner.alert_title, "等待你的回答");
      assert.equal(
        second.inner.alert_id,
        yield* sha256Hex(
          JSON.stringify(["t3-up-v1", ENVIRONMENT_ID, THREAD_ID, "waiting_for_input", "request-b"]),
        ),
      );
      assert.equal(second.inner.alert_group, first.inner.alert_group);
    }),
  );

  it.effect("shows starting and running work as a card without alerting, then clears it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* service.register(SESSION, cardRegistration);

      yield* setShell(shell({ status: "starting" }));
      yield* emit(runUpdated(THREAD_ID, "run:quiet", "running", now));
      yield* service.drain;
      assert.lengthOf(alerts(calls), 0);
      assert.lengthOf(cards(calls), 1);
      const startedOuter = decodeOuter(cards(calls)[0]!.body);
      assert.equal(startedOuter.signature, yield* signatureOf(SECRET_HEX, startedOuter.payload));
      const starting = fieldsOf(cards(calls)[0]!);
      assert.equal(starting.t3_kind, "agent_activity");
      assert.equal(starting.device_id, DEVICE_ID);
      assert.equal(starting.environment_id, ENVIRONMENT_ID);
      assert.equal(starting.active, "true");
      assert.equal(starting.activity_phase, "starting");
      assert.equal(starting.activity_chip, "Active");
      assert.equal(starting.activity_title, "1 active agent");
      assert.equal(starting.activity_line_0, "Connecting\tThread\tProject");
      assert.equal(starting.activity_path, `/threads/${ENVIRONMENT_ID}/${THREAD_ID}`);
      assert.isAtLeast(Number(starting.activity_expires_at), DateTime.toEpochMillis(now));
      assert.isUndefined(starting.alert_id);

      yield* setShell(shell({ status: "running" }));
      yield* emit(runUpdated(THREAD_ID, "run:quiet", "running", now));
      yield* service.drain;
      assert.lengthOf(cards(calls), 2);
      assert.equal(fieldsOf(cards(calls)[1]!).activity_line_0, "Working\tThread\tProject");
      assert.equal(fieldsOf(cards(calls)[1]!).activity_phase, "running");

      // Another event that leaves the card as it is sends nothing.
      yield* emit(runUpdated(THREAD_ID, "run:quiet", "running", now));
      yield* service.drain;
      assert.lengthOf(cards(calls), 2);

      yield* setShell(shell({ status: "idle" }));
      yield* emit(runUpdated(THREAD_ID, "run:quiet", "running", now));
      yield* service.drain;
      assert.lengthOf(cards(calls), 3);
      const cleared = fieldsOf(cards(calls)[2]!);
      assert.equal(cleared.active, "false");
      assert.equal(cleared.activity_expires_at, "0");
      assert.equal(cleared.activity_phase, "");
      assert.isUndefined(cleared.activity_line_0);
      assert.lengthOf(alerts(calls), 0);
      assert.isAbove(Number(fieldsOf(calls[1]!).updated_at), Number(starting.updated_at));
      assert.isAbove(
        Number(fieldsOf(calls[2]!).updated_at),
        Number(fieldsOf(calls[1]!).updated_at),
      );
      const status = yield* service.status(SESSION, device);
      assert.equal(status.lastError, null);
      assert.equal(status.lastHttpStatus, 200);
      assert.isTrue(status.liveUpdates);
    }),
  );

  it.effect("shows a device that registers mid-run the current card, and nothing when idle", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* setShell(shell({ status: "running" }));
      yield* emit(runUpdated(THREAD_ID, "run:late", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);

      // Alert-only registration never receives a card, even mid-run.
      yield* service.register(SESSION, registration);
      yield* service.drain;
      assert.lengthOf(calls, 0);

      yield* service.register(SESSION, cardRegistration);
      yield* service.drain;
      assert.lengthOf(calls, 1);
      assert.equal(fieldsOf(calls[0]!).activity_line_0, "Working\tThread\tProject");

      // An idempotent registration changes nothing on the device.
      yield* service.register(SESSION, cardRegistration);
      yield* service.drain;
      assert.lengthOf(calls, 1);

      yield* setShell(shell({ status: "idle" }));
      yield* emit(runUpdated(THREAD_ID, "run:late", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 2);
      assert.equal(fieldsOf(calls[1]!).active, "false");

      // A new device registering while idle has nothing to draw and receives nothing.
      const idle = yield* makeEventHarness();
      yield* idle.service.register(SESSION, cardRegistration);
      yield* idle.service.drain;
      assert.lengthOf(idle.calls, 0);
    }),
  );

  it.effect(
    "sends approval/input changes, a terminal card with its alert, and completion expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(STARTED_AT_MS);
        const cleared = Promise.withResolvers<void>();
        const { service, calls, emit, setShell } = yield* makeEventHarness({
          respond: (call) => {
            if (fieldsOf(call).activity_expires_at === "0") cleared.resolve();
            return new Response(null, { status: 200 });
          },
        });
        yield* service.register(SESSION, cardRegistration);
        yield* service.drain;

        yield* setShell(shell({ status: "running" }));
        yield* emit(runUpdated(THREAD_ID, "run:1", "running", yield* DateTime.now));
        yield* service.drain;
        yield* TestClock.adjust("1 second");

        yield* setShell(waitingOn("req-approval", "command", THREAD_ID, AFTER_START));
        yield* emit(runUpdated(THREAD_ID, "run:1", "running", yield* DateTime.now));
        yield* service.drain;
        yield* TestClock.adjust("1 second");

        yield* setShell(waitingOn("req-input", "user_input", THREAD_ID, AFTER_START));
        yield* emit(runUpdated(THREAD_ID, "run:1", "running", yield* DateTime.now));
        yield* service.drain;
        yield* TestClock.adjust("1 second");

        const completedAt = yield* DateTime.now;
        const completedAtIso = DateTime.formatIso(completedAt);
        yield* setShell({ ...completed("run:1", completedAtIso), updatedAt: completedAt });
        yield* emit(runUpdated(THREAD_ID, "run:1", "completed", completedAt));
        yield* service.drain;

        const list = alerts(calls);
        assert.lengthOf(list, 3);
        const approval = fieldsOf(list[0]!);
        const input = fieldsOf(list[1]!);
        const done = fieldsOf(list[2]!);
        assert.equal(approval.activity_phase, "waiting_for_approval");
        assert.equal(approval.activity_line_0, "Approval\tThread\tProject");
        assert.equal(approval.alert_title, "需要你的审批");
        assert.equal(input.activity_phase, "waiting_for_input");
        assert.equal(input.activity_line_0, "Input\tThread\tProject");
        assert.equal(input.alert_title, "等待你的回答");
        assert.equal(done.alert_title, "任务已完成");
        assert.equal(done.active, "false");
        assert.equal(done.activity_phase, "completed");
        assert.equal(done.activity_line_0, "Done\tThread\tProject");
        const deadline = DateTime.toEpochMillis(completedAt) + 15 * 60 * 1000;
        assert.equal(Number(done.activity_expires_at), deadline);

        yield* TestClock.adjust("16 minutes");
        yield* Effect.promise(() => cleared.promise);
        const clear = fieldsOf(calls.at(-1)!);
        assert.equal(clear.activity_expires_at, "0");
        assert.equal(clear.activity_path, "/");
        assert.isUndefined(clear.alert_id);

        const countAfterClear = calls.length;
        const renamedAt = yield* DateTime.now;
        const renamed = {
          ...completed("run:1", completedAtIso),
          title: "Renamed after expiry",
          updatedAt: renamedAt,
        };
        yield* setShell(renamed);
        yield* emit({
          id: EventId.make("event:rename-expired-result"),
          threadId: THREAD_ID,
          occurredAt: renamedAt,
          type: "thread.metadata-updated",
          payload: { ...renamed, lastVisitedAt: renamed.lastVisitedAt ?? null },
        });
        yield* service.drain;
        assert.lengthOf(calls, countAfterClear);
        assert.lengthOf(alerts(calls), 3);
      }),
  );

  it.effect("clears the card once when liveUpdates is turned off and isolates other devices", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const otherDeviceId = "fedcba9876543210fedcba9876543210";
      const otherEndpoint = "http://192.168.1.51:8080/up/other";
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* service.register(SESSION, cardRegistration);
      yield* service.register(SESSION, {
        deviceId: otherDeviceId,
        endpoint: otherEndpoint,
        secret: SECRET_HEX,
      });
      yield* service.drain;
      assert.lengthOf(calls, 0);

      yield* setShell(shell({ status: "running" }));
      yield* emit(runUpdated(THREAD_ID, "run:1", "running", now));
      yield* service.drain;
      const byUrl = (url: string) => calls.filter((call) => call.url === url);
      assert.lengthOf(byUrl(LAN_ENDPOINT), 1);
      assert.lengthOf(byUrl(otherEndpoint), 0);
      assert.isTrue((yield* service.status(SESSION, device)).liveUpdates);
      assert.isFalse(
        (yield* service.status(SESSION, { deviceId: otherDeviceId })).liveUpdates ?? true,
      );

      // Turning cards off keeps alerts flowing to ntfy and sends one explicit card clear.
      const off = yield* service.register(SESSION, { ...registration, liveUpdates: false });
      assert.isFalse(off.liveUpdates);
      yield* service.drain;
      assert.lengthOf(byUrl(LAN_ENDPOINT), 2);
      assert.equal(fieldsOf(byUrl(LAN_ENDPOINT)[1]!).active, "false");
      assert.equal(fieldsOf(byUrl(LAN_ENDPOINT)[1]!).alert_id, undefined);

      yield* setShell(waitingOn("req-1", "command"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "running", now));
      yield* service.drain;
      assert.lengthOf(alerts(byUrl(LAN_ENDPOINT)), 1);
      assert.isFalse(carriesCard(byUrl(LAN_ENDPOINT).at(-1)!));
      assert.lengthOf(byUrl(otherEndpoint), 1);

      // Turning cards back on shows the live card without re-sending an alert.
      const beforeReEnable = byUrl(LAN_ENDPOINT).length;
      yield* service.register(SESSION, cardRegistration);
      yield* service.drain;
      assert.lengthOf(byUrl(LAN_ENDPOINT), beforeReEnable + 1);
      assert.equal(fieldsOf(byUrl(LAN_ENDPOINT).at(-1)!).alert_id, undefined);
      assert.equal(fieldsOf(byUrl(LAN_ENDPOINT).at(-1)!).activity_phase, "waiting_for_approval");
    }),
  );

  it.effect("sends an ordered idle clear for each new card subscription", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      const firstId = "a".repeat(32);
      const disabledId = "b".repeat(32);
      const reenabledId = "c".repeat(32);
      yield* service.register(SESSION, { ...cardRegistration, activitySubscriptionId: firstId });
      yield* service.drain;
      assert.lengthOf(calls, 1);
      assert.equal(fieldsOf(calls[0]!).activity_subscription_id, firstId);
      assert.equal(fieldsOf(calls[0]!).activity_expires_at, "0");

      const now = yield* DateTime.now;
      yield* setShell(shell({ status: "running" }));
      yield* emit(runUpdated(THREAD_ID, "run:1", "running", now));
      yield* service.drain;
      assert.equal(fieldsOf(calls[1]!).activity_subscription_id, firstId);
      assert.equal(fieldsOf(calls[1]!).active, "true");

      yield* service.register(SESSION, { ...registration, activitySubscriptionId: disabledId });
      yield* service.drain;
      assert.equal(fieldsOf(calls[2]!).activity_subscription_id, disabledId);
      assert.equal(fieldsOf(calls[2]!).activity_expires_at, "0");

      yield* setShell(shell({ status: "idle" }));
      yield* emit(runUpdated(THREAD_ID, "run:1", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 3);

      yield* service.register(SESSION, {
        ...cardRegistration,
        activitySubscriptionId: reenabledId,
      });
      yield* service.drain;
      assert.lengthOf(calls, 4);
      const reenabled = fieldsOf(calls[3]!);
      assert.equal(reenabled.activity_subscription_id, reenabledId);
      assert.equal(reenabled.activity_expires_at, "0");
      assert.isAbove(Number(reenabled.updated_at), Number(fieldsOf(calls[2]!).updated_at));
      const outer = decodeOuter(calls[3]!.body);
      assert.equal(outer.signature, yield* signatureOf(SECRET_HEX, outer.payload));
      assert.lengthOf(alerts(calls), 0);
    }),
  );

  it.effect("keys card state by registration generation and survives server restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const sharedConfig = yield* Layer.build(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-unified-push-card-restart-",
        }).pipe(Layer.provide(NodeServices.layer)),
      );
      const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(Layer.succeedContext(sharedConfig)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const before = yield* makeEventHarness({
        sharedSecrets: secrets,
        startupThreads: [shell({ status: "running" })],
      });
      yield* before.service.register(SESSION, cardRegistration);
      yield* before.service.drain;
      assert.lengthOf(before.calls, 1);
      const firstGeneration = (yield* storedRegistry(before.secrets))?.devices[0]?.generation;

      // Endpoint rotation creates a new generation; the new endpoint is given the current card.
      yield* before.service.register(SESSION, {
        ...cardRegistration,
        endpoint: ROTATED_ENDPOINT,
        secret: ROTATED_SECRET_HEX,
      });
      yield* before.service.drain;
      const secondGeneration = (yield* storedRegistry(before.secrets))?.devices[0]?.generation;
      assert.notEqual(secondGeneration, firstGeneration);
      assert.lengthOf(
        before.calls.filter((call) => call.url === ROTATED_ENDPOINT),
        1,
      );
      assert.equal(
        fieldsOf(before.calls.filter((call) => call.url === ROTATED_ENDPOINT)[0]!).active,
        "true",
      );

      // The persisted device receives the reconstructed card before the next thread event.
      const after = yield* makeEventHarness({
        sharedSecrets: secrets,
        startupThreads: [shell({ status: "running" })],
      });
      yield* after.service.drain;
      assert.lengthOf(after.calls, 1);
      assert.equal(fieldsOf(after.calls[0]!).activity_line_0, "Working\tThread\tProject");
      assert.lengthOf(alerts(after.calls), 0);
      yield* after.setShell(shell({ status: "running", title: "Renamed thread" }));
      yield* after.emit(runUpdated(THREAD_ID, "run:restart", "running", now));
      yield* after.service.drain;
      assert.lengthOf(after.calls, 2);
      assert.equal(after.calls[1]?.url, ROTATED_ENDPOINT);
      assert.equal(fieldsOf(after.calls[1]!).activity_line_0, "Working\tRenamed thread\tProject");
      yield* after.emit(runUpdated(THREAD_ID, "run:restart", "running", now));
      yield* after.service.drain;
      assert.lengthOf(after.calls, 2);
      assert.equal((yield* after.service.status(SESSION, device)).liveUpdates, true);

      const idle = yield* makeEventHarness({ sharedSecrets: secrets, startupThreads: [] });
      yield* idle.service.drain;
      assert.lengthOf(idle.calls, 1);
      assert.equal(fieldsOf(idle.calls[0]!).activity_expires_at, "0");
      assert.lengthOf(alerts(idle.calls), 0);
    }),
  );

  it.effect("announces a parent while its subagent waits for approval", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const { service, calls, emit, setShell } = yield* makeEventHarness();
      yield* service.register(SESSION, registration);
      yield* setShell(completed("run:parent", PAST));
      yield* setShell(
        shell({
          id: CHILD_THREAD_ID,
          title: "Child",
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: THREAD_ID,
            relationshipToParent: "subagent",
          },
          createdBy: "agent",
          creationSource: "mcp",
          activityRunStatus: "running",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("child-request"),
            kind: "command",
            createdAt: DateTime.makeUnsafe(NOW),
          },
        }),
      );
      yield* emit(runUpdated(CHILD_THREAD_ID, "run:child", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      const first = decodeCall(calls[0]!);
      assert.equal(first.inner.alert_title, "需要你的审批");
      assert.equal(first.inner.alert_path, `/threads/${ENVIRONMENT_ID}/${THREAD_ID}`);
      assert.equal(
        first.inner.alert_id,
        yield* sha256Hex(
          JSON.stringify([
            "t3-up-v1",
            ENVIRONMENT_ID,
            THREAD_ID,
            "waiting_for_approval",
            "child-request",
          ]),
        ),
      );

      yield* emit(runUpdated(CHILD_THREAD_ID, "run:child", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
    }),
  );

  it.effect("does not re-announce a subagent wait that predates startup", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const waitingChild = (requestId: string, createdAt: string) =>
        waitingChildOf(THREAD_ID, requestId, createdAt, CHILD_THREAD_ID);
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        startupThreads: [shell({ status: "running" }), waitingChild("request-old", BEFORE_START)],
      });
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(CHILD_THREAD_ID, "run:child", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);

      yield* setShell(waitingChild("request-new", AFTER_START));
      yield* emit(runUpdated(CHILD_THREAD_ID, "run:child", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      assert.equal(
        decodeCall(calls[0]!).inner.alert_id,
        yield* sha256Hex(
          JSON.stringify([
            "t3-up-v1",
            ENVIRONMENT_ID,
            THREAD_ID,
            "waiting_for_approval",
            "request-new",
          ]),
        ),
      );
    }),
  );

  it.effect("announces waits that appear during the startup window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { service, calls, emit } = yield* makeEventHarness({
        startupThreads: [
          waitingOn("request-during-startup", "command", THREAD_ID, AFTER_START),
          shell({
            id: SECOND_PARENT_ID,
            lineage: {
              rootThreadId: SECOND_PARENT_ID,
              parentThreadId: null,
              relationshipToParent: null,
            },
            status: "running",
          }),
          waitingChildOf(SECOND_PARENT_ID, "child-during-startup", AFTER_START, SECOND_CHILD_ID),
        ],
        beforeBaselineRead: Deferred.succeed(reading, undefined).pipe(
          Effect.asVoid,
          Effect.andThen(Deferred.await(release)),
        ),
      });
      yield* Deferred.await(reading);
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(THREAD_ID, "run:during-startup", "running", now));
      yield* emit(runUpdated(SECOND_CHILD_ID, "run:during-startup", "running", now));
      yield* Deferred.succeed(release, undefined);
      yield* service.drain;
      assert.lengthOf(calls, 2);
      const delivered = calls.map((call) => decodeCall(call).inner.alert_id).sort();
      const expected = yield* Effect.forEach(
        [
          ["t3-up-v1", ENVIRONMENT_ID, THREAD_ID, "waiting_for_approval", "request-during-startup"],
          [
            "t3-up-v1",
            ENVIRONMENT_ID,
            SECOND_PARENT_ID,
            "waiting_for_approval",
            "child-during-startup",
          ],
        ],
        (parts) => sha256Hex(JSON.stringify(parts)),
      );
      assert.deepEqual(delivered, [...expected].sort());
    }),
  );

  it.effect("does not deliver to a device unregistered while queued for a delivery slot", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const queuedDevice = { deviceId: "a".repeat(32) };
      const queuedEndpoint = "http://192.168.1.50:8080/up/queued";
      const blockers = ["1", "2", "3", "4"].map((digit) => digit.padStart(32, "0"));
      let releaseRequests = () => {};
      const requestsHeld = new Promise<void>((resolve) => {
        releaseRequests = resolve;
      });
      let requestsReached = 0;
      let slotsTaken = () => {};
      const allSlotsTaken = new Promise<void>((resolve) => {
        slotsTaken = resolve;
      });
      let releaseCheck = () => {};
      const checkHeld = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      let checks = 0;
      let batchChecking = () => {};
      const batchCheckStarted = new Promise<void>((resolve) => {
        batchChecking = resolve;
      });
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        respond: (call) => {
          if (call.url === queuedEndpoint) return new Response(null, { status: 200 });
          requestsReached += 1;
          if (requestsReached === 4) slotsTaken();
          return requestsHeld.then(() => new Response(null, { status: 200 }));
        },
        verifyActive: () => {
          checks += 1;
          if (checks <= 4) return Effect.void;
          if (checks === 5) {
            batchChecking();
            return Effect.promise(() => checkHeld);
          }
          return Effect.void;
        },
      });
      yield* service.register(SESSION, {
        ...registration,
        ...queuedDevice,
        endpoint: queuedEndpoint,
      });
      yield* Effect.forEach(
        blockers,
        (deviceId) =>
          service.register(SESSION, {
            ...registration,
            deviceId,
            endpoint: `http://192.168.1.50:8080/up/${deviceId}`,
          }),
        { discard: true },
      );
      const held = yield* Effect.forEach(blockers, (deviceId) =>
        service.test(SESSION, { deviceId }).pipe(Effect.forkScoped),
      );
      yield* Effect.promise(() => allSlotsTaken);
      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* Effect.promise(() => batchCheckStarted);
      yield* service.unregister(SESSION, queuedDevice);
      releaseCheck();
      releaseRequests();
      yield* Fiber.awaitAll(held);
      yield* service.drain;
      assert.equal(calls.filter((call) => call.url === queuedEndpoint).length, 0);
      assert.deepEqual(yield* service.status(SESSION, queuedDevice), UNREGISTERED);
      assert.isAtLeast(calls.length, 4);
    }),
  );

  it.effect.each([
    { label: "unregistered", change: "unregister" },
    { label: "revoked", change: "revoke" },
  ] as const)("drops the retry when the device is $label during the backoff", ({ change }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const access = yield* Ref.make<"active" | "revoked">("active");
      let firstCallReached = () => {};
      const firstCall = new Promise<void>((resolve) => {
        firstCallReached = resolve;
      });
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        respond: (call) => {
          if (call.attempt > 1) return new Response(null, { status: 200 });
          firstCallReached();
          return new Response(null, { status: 503 });
        },
        verifyActive: () =>
          Ref.get(access).pipe(
            Effect.flatMap((state) =>
              state === "active"
                ? Effect.void
                : Effect.fail(
                    new SessionStore.UnknownSessionTokenError({ sessionId: SESSION.sessionId }),
                  ),
            ),
          ),
      });
      yield* service.register(SESSION, registration);
      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* Effect.promise(() => firstCall);
      if (change === "unregister") {
        yield* service.unregister(SESSION, device);
      } else {
        yield* Ref.set(access, "revoked");
      }
      yield* TestClock.adjust("2 seconds");
      yield* TestClock.adjust("2 seconds");
      yield* service.drain;
      assert.lengthOf(calls, 1);
      const status = yield* service.status(SESSION, device);
      if (change === "unregister") {
        assert.deepEqual(status, UNREGISTERED);
      } else {
        assert.equal(status.registered, true);
        assert.equal(status.lastAttemptAt, null);
        assert.equal(status.lastError, null);
        assert.equal(status.lastHttpStatus, null);
      }
    }),
  );

  it.effect(
    "moves the registration to a new session and ignores the old session's late results",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nextSession = session("user-a", "up-session-a2");
        let answer = (_response: Response) => {};
        let requestReached = () => {};
        const requestHeld = new Promise<void>((resolve) => {
          requestReached = resolve;
        });
        let releaseCheck = () => {};
        const checkHeld = new Promise<void>((resolve) => {
          releaseCheck = resolve;
        });
        let checks = 0;
        let oldSessionChecking = () => {};
        const oldSessionCheckStarted = new Promise<void>((resolve) => {
          oldSessionChecking = resolve;
        });
        const { service, secrets, emit, setShell } = yield* makeEventHarness({
          respond: (call) => {
            if (call.attempt !== 1) return new Response(null, { status: 200 });
            requestReached();
            return new Promise<Response>((resolve) => {
              answer = resolve;
            });
          },
          verifyActive: () => {
            checks += 1;
            if (checks === 1) return Effect.void;
            oldSessionChecking();
            return Effect.promise(() => checkHeld).pipe(
              Effect.andThen(
                Effect.fail(
                  new SessionStore.UnknownSessionTokenError({ sessionId: SESSION.sessionId }),
                ),
              ),
            );
          },
        });
        yield* service.register(SESSION, registration);
        const oldGeneration = (yield* storedRegistry(secrets))?.devices[0]?.generation;
        const stale = yield* service.test(SESSION, device).pipe(Effect.forkScoped);
        yield* Effect.promise(() => requestHeld);
        yield* setShell(completed("run:1"));
        yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
        yield* Effect.promise(() => oldSessionCheckStarted);
        const moved = yield* service.register(nextSession, registration);
        assert.equal(moved.registered, true);

        releaseCheck();
        answer(new Response(null, { status: 410 }));
        yield* Fiber.await(stale);
        yield* service.drain;
        const devices = (yield* storedRegistry(secrets))?.devices ?? [];
        assert.lengthOf(devices, 1);
        assert.notEqual(devices[0]?.generation, oldGeneration);
        assert.equal((yield* service.status(nextSession, device)).registered, true);
        assert.equal((yield* service.status(SESSION, device)).registered, true);
      }),
  );

  it.effect("does not re-announce a dated background wait that predates startup", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const { service, calls, emit } = yield* makeEventHarness({
        startupThreads: [backgroundWait(BEFORE_START)],
      });
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(THREAD_ID, "run:old", "running", now));
      yield* emit(runUpdated(THREAD_ID, "run:old", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);
    }),
  );

  it.effect("announces an undated background wait once after startup", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(STARTED_AT_MS);
      const now = yield* DateTime.now;
      const { service, calls, emit } = yield* makeEventHarness({
        startupThreads: [backgroundWait(undefined)],
      });
      yield* service.register(SESSION, registration);
      yield* emit(runUpdated(THREAD_ID, "run:old", "running", now));
      yield* emit(runUpdated(THREAD_ID, "run:old", "running", now));
      yield* service.drain;
      assert.lengthOf(calls, 1);
      assert.equal(decodeCall(calls[0]!).inner.alert_title, "等待你的回答");
    }),
  );

  it.effect("does not post after an unregister that completed during the session check", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const gate = pausingSessionStore(2);
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        verifyActive: gate.verifyActive,
      });
      yield* service.register(SESSION, registration);
      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* Effect.promise(() => gate.pauseReached);
      assert.lengthOf(calls, 0);
      assert.deepEqual(yield* service.unregister(SESSION, device), UNREGISTERED);
      assert.lengthOf(calls, 0);
      gate.release();
      yield* service.drain;
      assert.lengthOf(calls, 0);
      assert.deepEqual(yield* service.status(SESSION, device), UNREGISTERED);
    }),
  );

  it.effect("test() reports not_registered without posting after a concurrent unregister", () =>
    Effect.gen(function* () {
      const gate = pausingSessionStore(1);
      const { service, calls } = yield* makeTestService({ verifyActive: gate.verifyActive });
      yield* service.register(SESSION, registration);
      const probe = yield* Effect.forkScoped(Effect.flip(service.test(SESSION, device)));
      yield* Effect.promise(() => gate.pauseReached);
      assert.deepEqual(yield* service.unregister(SESSION, device), UNREGISTERED);
      assert.lengthOf(calls, 0);
      gate.release();
      assert.include(yield* Fiber.join(probe), {
        _tag: "UnifiedPushError",
        code: "not_registered",
      });
      assert.lengthOf(calls, 0);
      assert.deepEqual(yield* service.status(SESSION, device), UNREGISTERED);
    }),
  );

  it.effect("test() does not report success when the session check is unavailable", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeTestService({
        verifyActive: () =>
          Effect.fail(
            new SessionStore.SessionCredentialVerificationError({
              sessionId: SESSION.sessionId,
              cause: new Error("database unavailable"),
            }),
          ),
      });
      yield* service.register(SESSION, registration);
      const result = yield* service.test(SESSION, device);
      assert.lengthOf(calls, 0);
      assert.equal(result.registered, true);
      assert.equal(result.lastError, "network_error");
      assert.equal(result.lastHttpStatus, null);
      assert.isNotNull(result.lastAttemptAt);
      assert.equal(result.lastSuccessAt, null);
      const stored = yield* service.status(SESSION, device);
      assert.equal(stored.lastError, "network_error");
      assert.equal(stored.lastAttemptAt, result.lastAttemptAt);
    }),
  );

  it.effect("stops delivering once the session is revoked", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const access = yield* Ref.make<"active" | "unavailable" | "revoked">("active");
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        verifyActive: () =>
          Ref.get(access).pipe(
            Effect.flatMap((state) =>
              state === "active"
                ? Effect.void
                : Effect.fail(
                    state === "revoked"
                      ? new SessionStore.UnknownSessionTokenError({
                          sessionId: SESSION.sessionId,
                        })
                      : new SessionStore.SessionCredentialVerificationError({
                          sessionId: SESSION.sessionId,
                          cause: new Error("database unavailable"),
                        }),
                  ),
            ),
          ),
      });
      yield* service.register(SESSION, registration);

      yield* Ref.set(access, "unavailable");
      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);
      const paused = yield* service.status(SESSION, device);
      assert.equal(paused.registered, true);
      assert.equal(paused.lastAttemptAt, null);
      assert.equal(paused.lastError, null);

      yield* Ref.set(access, "revoked");
      yield* setShell(completed("run:2"));
      yield* emit(runUpdated(THREAD_ID, "run:2", "completed", now));
      yield* service.drain;
      assert.lengthOf(calls, 0);
      assert.deepEqual(yield* service.status(SESSION, device), UNREGISTERED);
    }),
  );

  it.effect.each([
    {
      label: "503",
      respond: () => new Response(null, { status: 503 }),
      delay: "2 seconds",
    },
    {
      label: "429 with Retry-After",
      respond: () => new Response(null, { status: 429, headers: { "retry-after": "5" } }),
      delay: "5 seconds",
    },
  ] as const)("retries a transient $label once", ({ respond, delay }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      let firstCallReached = () => {};
      const firstCall = new Promise<void>((resolve) => {
        firstCallReached = resolve;
      });
      const { service, calls, emit, setShell } = yield* makeEventHarness({
        respond: (call) => {
          if (call.attempt > 1) return new Response(null, { status: 200 });
          firstCallReached();
          return respond();
        },
      });
      yield* service.register(SESSION, registration);
      yield* setShell(completed("run:1"));
      yield* emit(runUpdated(THREAD_ID, "run:1", "completed", now));
      yield* Effect.promise(() => firstCall);
      yield* TestClock.adjust(delay);
      yield* TestClock.adjust(delay);
      yield* service.drain;
      assert.lengthOf(calls, 2);
      assert.equal(calls[0]?.body, calls[1]?.body);
      const status = yield* service.status(SESSION, device);
      assert.equal(status.lastError, null);
      assert.equal(status.lastHttpStatus, 200);
      assert.equal(status.lastSuccessAt, status.lastAttemptAt);
    }),
  );
});
