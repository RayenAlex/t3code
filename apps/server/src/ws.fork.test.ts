import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { layerTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import {
  deriveConnectionSecurityContext,
  extractTailscaleServeHostFromDirectEndpoints,
} from "./ws.ts";
import * as Ws from "./ws.ts";

const makeTestServerProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-27T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeTestProviderInstance = (overrides: Partial<ProviderInstance> = {}): ProviderInstance => {
  const instanceId = overrides.instanceId ?? ProviderInstanceId.make("codex");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("codex");
  const provider = makeTestServerProvider({ instanceId, driver: driverKind });
  return {
    instanceId,
    driverKind,
    continuationIdentity: defaultProviderContinuationIdentity({ driverKind, instanceId }),
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId,
      driver: driverKind,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("openSession is not exercised by ws tests"),
    },
    textGeneration: fromRunner("ws-test", () =>
      Effect.die("textGeneration is not exercised by ws tests"),
    ),
    ...overrides,
  };
};

const pickWsRpcs = <
  const Tags extends ReadonlyArray<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES>,
>(
  tags: Tags,
) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  );

it("derives transport confidentiality without trusting spoofed forwarded headers or proxied plaintext HTTP", () => {
  const makeReq = (input: {
    readonly remoteAddress?: string;
    readonly encrypted?: boolean;
    readonly protocol?: string;
    readonly headers?: Readonly<Record<string, string>>;
  }) =>
    ({
      protocol: input.protocol ?? "http",
      headers: input.headers ?? {},
      source: {
        socket: {
          remoteAddress: input.remoteAddress ?? "203.0.113.10",
          ...(input.encrypted === undefined ? {} : { encrypted: input.encrypted }),
        },
      },
    }) as never;

  const baseSession = {
    sessionId: AuthSessionId.make("sess-1"),
    subject: "one-time-token",
    method: "bearer-access-token" as const,
    scopes: [],
  };

  const desktopSession = {
    sessionId: AuthSessionId.make("sess-desktop"),
    subject: "desktop-bootstrap",
    method: "bearer-access-token" as const,
    scopes: [],
  };

  const cloudSession = {
    sessionId: AuthSessionId.make("sess-cloud"),
    subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
    method: "bearer-access-token" as const,
    scopes: [],
  };

  // Spoofed x-forwarded-proto on remote non-TLS socket must remain non-confidential.
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "203.0.113.10",
        headers: { "x-forwarded-proto": "https" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );

  // Proxied plaintext HTTP arriving from loopback reverse proxy must remain non-confidential.
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "http" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );

  // Even when Tailscale Serve is enabled, arbitrary loopback `x-forwarded-proto: https` without
  // authentic Tailscale Serve entry headers (Tailscale IP and *.ts.net host)
  // must remain non-confidential.
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "100.64.0.2", "x-forwarded-proto": "https" },
      }),
      baseSession,
      "linux",
      {},
      { tailscaleServeEnabled: true, tailscaleServeHost: "box.tailnet.ts.net" },
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "box.tailnet.ts.net",
          "x-forwarded-for": "100.64.0.2",
          "x-forwarded-proto": "http, https",
          "tailscale-user-login": "alice@example.com",
        },
      }),
      baseSession,
      "linux",
      {},
      { tailscaleServeEnabled: true, tailscaleServeHost: "box.tailnet.ts.net" },
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "other.tailnet.ts.net",
          "x-forwarded-for": "100.64.0.2",
          "x-forwarded-proto": "https",
          "tailscale-user-login": "alice@example.com",
        },
      }),
      baseSession,
      "linux",
      {},
      { tailscaleServeEnabled: true, tailscaleServeHost: "box.tailnet.ts.net" },
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "box.tailnet.ts.net",
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-proto": "https",
          "tailscale-user-login": "alice@example.com",
        },
      }),
      baseSession,
      "linux",
      {},
      { tailscaleServeEnabled: true, tailscaleServeHost: "box.tailnet.ts.net" },
    ).isTransportConfidential,
  );
  // Authentic Tailscale Serve request (including tagged devices without Tailscale-User-* headers)
  // is confidential only when Tailscale Serve is enabled.
  const authenticTailscaleReq = makeReq({
    remoteAddress: "127.0.0.1",
    headers: {
      host: "box.tailnet.ts.net",
      "x-forwarded-for": "100.64.0.2",
      "x-forwarded-proto": "https",
      "tailscale-user-login": "alice@example.com",
    },
  });
  assert.isFalse(
    deriveConnectionSecurityContext(authenticTailscaleReq, baseSession, "linux", {})
      .isTransportConfidential,
  );
  assert.isTrue(
    deriveConnectionSecurityContext(
      authenticTailscaleReq,
      baseSession,
      "linux",
      {},
      {
        tailscaleServeEnabled: true,
        tailscaleServeHost: "box.tailnet.ts.net",
      },
    ).isTransportConfidential,
  );

  // Tailscale tagged device requests omit Tailscale-User-Login / Tailscale-User-Name.
  const taggedTailscaleReq = makeReq({
    remoteAddress: "127.0.0.1",
    headers: {
      host: "box.tailnet.ts.net",
      "x-forwarded-for": "fd7a:115c:a1e0::42",
      "x-forwarded-proto": "https",
    },
  });
  assert.isTrue(
    deriveConnectionSecurityContext(
      taggedTailscaleReq,
      baseSession,
      "linux",
      {},
      {
        tailscaleServeEnabled: true,
        tailscaleServeHost: "box.tailnet.ts.net",
      },
    ).isTransportConfidential,
  );
  // Conflicting proxy headers still reject Tailscale Serve requests.
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "box.tailnet.ts.net",
          "x-forwarded-for": "100.64.0.2",
          "x-forwarded-proto": "https",
          via: "1.1 proxy",
        },
      }),
      baseSession,
      "linux",
      {},
      {
        tailscaleServeEnabled: true,
        tailscaleServeHost: "box.tailnet.ts.net",
      },
    ).isTransportConfidential,
  );

  // DirectEndpoints often lists a bound HTTP tailnet IP before the HTTPS *.ts.net Serve entry;
  // only the HTTPS *.ts.net Serve host may be selected for host matching.
  const resolvedServeHost = extractTailscaleServeHostFromDirectEndpoints([
    { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
    { kind: "tailnet", httpBaseUrl: "http://100.64.0.5:3773/" },
    { kind: "tailnet", httpBaseUrl: "https://box.tailnet.ts.net/" },
  ]);
  assert.strictEqual(resolvedServeHost, "box.tailnet.ts.net");
  assert.isUndefined(
    extractTailscaleServeHostFromDirectEndpoints([
      { kind: "tailnet", httpBaseUrl: "http://100.64.0.5:3773/" },
      { kind: "tailnet", httpBaseUrl: "https://not-tailscale.example.com/" },
    ]),
  );
  assert.isTrue(
    deriveConnectionSecurityContext(
      taggedTailscaleReq,
      baseSession,
      "linux",
      {},
      {
        tailscaleServeEnabled: true,
        tailscaleServeHost: resolvedServeHost,
      },
    ).isTransportConfidential,
  );

  // Direct unproxied loopback counts as confidential, while local proxies without standard
  // X-Forwarded-* headers (missing Host, non-loopback Host, Via header, or plaintext remote Origin)
  // are rejected.
  assert.isTrue(
    deriveConnectionSecurityContext(
      makeReq({ remoteAddress: "127.0.0.1", headers: { host: "localhost:3773" } }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({ remoteAddress: "127.0.0.1", headers: {} }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: { host: "localhost:3773", via: "1.1 nginx" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: { host: "devbox.internal:3773" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: { host: "localhost:3773", origin: "http://192.168.1.20:5173" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );

  // WSL NAT Desktop connects directly from the host to the WSL virtual NIC over non-loopback HTTP
  // with a desktop-bootstrap session and no reverse-proxy forwarding headers.
  const desktopWslNat = deriveConnectionSecurityContext(
    makeReq({
      remoteAddress: "172.24.16.1",
      headers: { host: "172.24.16.2:3773", origin: "http://172.24.16.2:3773" },
    }),
    desktopSession,
    "linux",
    {},
  );
  assert.isTrue(desktopWslNat.isTransportConfidential);
  assert.isFalse(desktopWslNat.isDesktopLocal);

  // Proxied desktop-bootstrap requests and non-desktop private-network plaintext clients remain rejected.
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "172.24.16.1",
        headers: {
          host: "172.24.16.2:3773",
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-proto": "https",
        },
      }),
      desktopSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "172.24.16.1",
        headers: { host: "172.24.16.2:3773" },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );

  // Desktop and Cloud Connect session subjects must NOT blindly bypass transport checks.
  const desktopRemoteHttp = deriveConnectionSecurityContext(
    makeReq({ remoteAddress: "203.0.113.10", headers: { host: "devbox.internal:3773" } }),
    desktopSession,
    "darwin",
    {},
  );
  assert.isFalse(desktopRemoteHttp.isTransportConfidential);
  assert.isFalse(desktopRemoteHttp.isDesktopLocal);

  const desktopLoopback = deriveConnectionSecurityContext(
    makeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:3773" } }),
    desktopSession,
    "darwin",
    {},
  );
  assert.isTrue(desktopLoopback.isTransportConfidential);
  assert.isTrue(desktopLoopback.isDesktopLocal);

  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({ remoteAddress: "203.0.113.10", headers: { host: "devbox.internal:3773" } }),
      cloudSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "tunnel.example.com",
          "x-forwarded-proto": "https",
          "cf-ray": "ray-123",
          "cf-connecting-ip": "203.0.113.5",
          "cf-visitor": '{"scheme":"http"}',
        },
      }),
      cloudSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isTrue(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "tunnel.example.com",
          "x-forwarded-proto": "https",
          "cf-ray": "ray-123",
          "cf-connecting-ip": "203.0.113.5",
          "cf-visitor": '{"scheme":"https"}',
        },
      }),
      cloudSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
  assert.isFalse(
    deriveConnectionSecurityContext(
      makeReq({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "tunnel.example.com",
          "x-forwarded-proto": "https",
          "cf-ray": "ray-123",
          "cf-connecting-ip": "203.0.113.5",
          "cf-visitor": '{"scheme":"https"}',
        },
      }),
      baseSession,
      "linux",
      {},
    ).isTransportConfidential,
  );
});

// What the dispatch RPC handler needs beyond the orchestration base: the server is up, and text
// extraction is never asked for by a delegated task.
const layerDispatchCommandServices = Layer.mergeAll(
  DocumentText.layer,
  Layer.succeed(
    ServerRuntimeStartup.ServerRuntimeStartup,
    ServerRuntimeStartup.ServerRuntimeStartup.of({
      awaitCommandReady: Effect.void,
      markHttpListening: Effect.void,
      enqueueCommand: (effect) => effect,
    }),
  ),
  layerTestAnalytics,
);

const layerDispatchCommandTestBase = makeMcpTestBaseLayer({
  prefix: "t3-ws-dispatch-",
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
    makeTestProviderInstance().orchestrationAdapter,
  ]),
  settings: {
    providerInstances: {
      [ProviderInstanceId.make("codex")]: { driver: "codex", enabled: true },
    },
  },
});

it("withoutClientPartnerPurpose drops a client's partnerPurpose from delegated task commands only", () => {
  const parentThreadId = ThreadId.make("thread:ws-partner-parent");
  const parentRunId = RunId.make("run:ws-partner-parent");
  const parentNodeId = NodeId.make("node:ws-partner-parent");
  const instanceId = ProviderInstanceId.make("codex");
  const request: OrchestrationV2Command = {
    type: "delegated_task.request",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:ws-partner-request"),
    parentThreadId,
    parentRunId,
    parentNodeId,
    task: "Review the change.",
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    partnerPurpose: "review",
  };
  const cleaned = Ws.withoutClientPartnerPurpose(request);
  assert.notStrictEqual(cleaned, request);
  assert.isFalse(Object.hasOwn(cleaned, "partnerPurpose"));
  assert.isTrue(Object.hasOwn(request, "partnerPurpose"));
  assert.strictEqual(cleaned.commandId, request.commandId);
  assert.strictEqual(cleaned.type, "delegated_task.request");

  const recorded: OrchestrationV2ServerCommand = {
    type: "delegated_task.remote.request",
    commandId: CommandId.make("command:ws-partner-remote-request"),
    parentThreadId,
    parentRunId,
    parentNodeId,
    task: "Review the change over there.",
    partnerPurpose: "implement",
    driver: ProviderDriverKind.make("remote"),
    modelSelection: { instanceId, model: "gpt-5.4" },
    remoteChild: {
      environmentId: EnvironmentId.make("environment:ws-partner-box"),
      threadId: ThreadId.make("thread:ws-partner-box"),
      label: "Box",
    },
    completionWake: "always",
  };
  const cleanedRecord = Ws.withoutClientPartnerPurpose(recorded);
  assert.notStrictEqual(cleanedRecord, recorded);
  assert.isFalse(Object.hasOwn(cleanedRecord, "partnerPurpose"));
  assert.isTrue(Object.hasOwn(recorded, "partnerPurpose"));

  // Any other command is the client's own, as it came.
  const message: OrchestrationV2Command = {
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:ws-partner-message"),
    threadId: parentThreadId,
    messageId: MessageId.make("message:ws-partner-message"),
    text: "Ship it.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  };
  assert.strictEqual(Ws.withoutClientPartnerPurpose(message), message);

  // A delegated task that claims no partner is the client's own too.
  const { partnerPurpose: _claimed, ...unclaimed } = request;
  assert.strictEqual(Ws.withoutClientPartnerPurpose(unclaimed), unclaimed);
});

it.effect(
  "dispatchCommand records a delegated task without the partnerPurpose a client sends",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:ws-partner-stamp");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:ws-partner:create"),
        threadId,
        projectId: ProjectId.make("project:ws-partner"),
        title: "WS partner stamp",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:ws-partner:start"),
        threadId,
        messageId: MessageId.make("message:ws-partner:start"),
        text: "Ship it.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;

      const client = yield* RpcTest.makeClient(
        pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.dispatchCommand]),
      ).pipe(
        Effect.provide(
          Ws.layerOrchestrationDispatchWsRpc({
            currentSession: {
              sessionId: AuthSessionId.make("ws-partner-stamp"),
              subject: "ws-partner-stamp",
              method: "browser-session-cookie",
              scopes: [],
            },
            clientAnalyticsProps: {},
          }).pipe(
            Layer.provide(layerDispatchCommandServices),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
          ),
        ),
      );
      const result = yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "delegated_task.request",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:ws-partner:delegate"),
        parentThreadId: threadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task: "Review the change.",
        partnerPurpose: "review",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      assert.isDefined(result.sequence);

      const { subagents } = yield* orchestrator.getThreadRecords(threadId, ["subagents"]);
      assert.lengthOf(subagents, 1);
      assert.isUndefined(subagents[0]?.partnerPurpose);
      // Nothing reached the budget ledger either: no partner task row exists for the thread.
      const sql = yield* SqlClient.SqlClient;
      const ledger =
        yield* sql`SELECT partner_task_id FROM model_partner_tasks WHERE thread_id = ${threadId}`;
      assert.lengthOf(ledger, 0);
    }).pipe(Effect.provide(layerDispatchCommandTestBase), Effect.scoped),
);
