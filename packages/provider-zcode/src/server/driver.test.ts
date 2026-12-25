import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AcpSessionRequestLogEvent } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { resolveProviderMaintenanceCapabilitiesEffect } from "@t3tools/provider-core/server/maintenanceResolver";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { ZcodeSettings } from "../settings.ts";
import {
  buildZcodeAcpSpawnInput,
  makeZcodeAcpRuntime,
  makeZcodeTodoWritePlans,
  normalizeZcodeMcpToolError,
  resolveZcodePaths,
  zcodeApprovalOptions,
  zcodeModeValue,
  zcodePermissionDisposition,
} from "./acpSupport.ts";
import { makeZcodeAdapterV2, makeZcodeAdapterV2Driver, zcodePromptFailure } from "./adapter.ts";
import { ZcodeDriver, ZcodeMaintenanceResolver } from "./driver.ts";
import {
  checkZcodeProviderStatus,
  isIncompatibleZcodeBridgeVersion,
  zcodeModelsFromConfigOptions,
} from "./status.ts";

const decodeSettings = Schema.decodeUnknownSync(ZcodeSettings);

function makeMemoryFs(files: Readonly<Record<string, string>>) {
  const map = new Map(Object.entries(files));
  const dirs = new Set<string>();
  for (const file of map.keys()) {
    let cur = file;
    while (true) {
      const idx = cur.lastIndexOf("/");
      if (idx <= 0) break;
      cur = cur.slice(0, idx);
      dirs.add(cur);
    }
  }
  return FileSystem.makeNoop({
    exists: (p) => Effect.succeed(map.has(p) || dirs.has(p)),
    readFileString: (p) =>
      map.has(p)
        ? Effect.succeed(map.get(p)!)
        : Effect.fail(
            new Error(`ENOENT: ${p}`) as unknown as import("effect/PlatformError").PlatformError,
          ),
    readDirectory: (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Set<string>();
      for (const entry of [...map.keys(), ...dirs]) {
        if (!entry.startsWith(prefix)) continue;
        const rest = entry.slice(prefix.length);
        const first = rest.split("/", 1)[0];
        if (first) children.add(first);
      }
      return Effect.succeed([...children]);
    },
    stat: (p) =>
      dirs.has(p)
        ? Effect.succeed({ type: "Directory" } as FileSystem.File.Info)
        : map.has(p)
          ? Effect.succeed({ type: "File" } as FileSystem.File.Info)
          : Effect.fail(
              new Error(`ENOENT: ${p}`) as unknown as import("effect/PlatformError").PlatformError,
            ),
  });
}

describe("ZCode ACP support", () => {
  it("maps runtime policy to build/yolo modes without bypassing overrides", () => {
    assert.equal(zcodeModeValue({ runtimeMode: "approval-required" }), "build");
    assert.equal(zcodeModeValue({ runtimeMode: "auto-accept-edits" }), "build");
    assert.equal(zcodeModeValue({ runtimeMode: "full-access" }), "yolo");
    assert.equal(
      zcodeModeValue({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
      "build",
    );
    assert.equal(
      zcodeModeValue({ runtimeMode: "full-access", sandboxPolicy: "workspace-write" }),
      "build",
    );
  });

  it("refuses to auto-approve persistent allow_always grants", () => {
    const request = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-1", kind: "edit" as const, title: "Write file" },
      options: [
        { optionId: "allow_project", name: "Allow project", kind: "allow_always" as const },
        { optionId: "deny", name: "Deny", kind: "reject_once" as const },
      ],
    };
    assert.equal(
      zcodePermissionDisposition({ runtimeMode: "full-access", cwd: "/work" }, request),
      "ask",
    );
    assert.deepEqual(zcodeApprovalOptions(request), [
      { decision: "acceptForSession", label: "Always allow" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
  });

  it("detects zcode-acp-server 0.98.0 ACP v2 incompatibility", () => {
    assert.isTrue(
      isIncompatibleZcodeBridgeVersion({
        agentName: "zcode-acp-server",
        version: "0.98.0",
        protocolVersion: 2,
      }),
    );
    assert.isFalse(
      isIncompatibleZcodeBridgeVersion({
        agentName: "zcode-acp-server",
        version: "0.95.1",
        protocolVersion: 1,
      }),
    );
    assert.isFalse(
      isIncompatibleZcodeBridgeVersion({
        agentName: "zcode-acp-server",
        version: "0.98.0",
        protocolVersion: 1,
      }),
    );
  });

  it("extracts models and thought options while hiding policy-owned mode option", () => {
    const models = zcodeModelsFromConfigOptions([
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "account:bigmodel-individual-coding-plan\\GLM-5.3",
        options: [
          {
            value: "account:bigmodel-individual-coding-plan\\GLM-5.3",
            name: "GLM-5.3",
          },
          {
            value: "account:bigmodel-individual-coding-plan\\GLM-5.3-Flash",
            name: "GLM-5.3-Flash",
          },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        type: "select",
        category: "mode",
        currentValue: "yolo",
        options: [
          { value: "build", name: "Build" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      {
        id: "thought",
        name: "Thinking",
        type: "select",
        category: "thought_level",
        currentValue: "max",
        options: [
          { value: "low", name: "Low" },
          { value: "max", name: "Max" },
        ],
      },
    ]);
    assert.isDefined(models);
    assert.equal(models.length, 2);
    assert.equal(models[0]?.slug, "account:bigmodel-individual-coding-plan\\GLM-5.3");
    assert.equal(models[0]?.isDefault, true);
    const descriptorIds = (models[0]?.capabilities?.optionDescriptors ?? []).map((d) => d.id);
    assert.deepEqual(descriptorIds, ["thought"]);
  });

  it("classifies quota errors as usage_limit without matching arbitrary 1005 numbers", () => {
    for (const errorMessage of [
      "1005 exceed quota limit",
      "Error code: 1005",
      '{"code": 1005, "msg": "quota"}',
      "status=1005",
      "rate limit exceeded",
    ]) {
      const quota = zcodePromptFailure(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          method: "session/prompt",
          errorMessage,
        }),
      );
      assert.equal(quota.class, "usage_limit", `expected usage_limit for: ${errorMessage}`);
    }

    const code1005 = zcodePromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: 1005,
        method: "session/prompt",
        errorMessage: "upstream rejected request",
      }),
    );
    assert.equal(code1005.class, "usage_limit");

    for (const errorMessage of [
      "connection reset",
      "ECONNREFUSED 127.0.0.1:1005",
      "SyntaxError at /app/src/index.ts:1005:12",
      "Failed to bind port 1005",
    ]) {
      const generic = zcodePromptFailure(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          method: "session/prompt",
          errorMessage,
        }),
      );
      assert.equal(generic.class, "provider_error", `expected provider_error for: ${errorMessage}`);
    }
  });

  it("makes the bridge's fetch honor proxy env vars", () => {
    const resolved = {
      bridgeCommand: "zcode-acp-server",
      bridgeArgs: [],
      cliBinaryPath: undefined,
      builtinProviderConfigFile: undefined,
      personalProviderConfigFile: undefined,
    };
    const proxied = buildZcodeAcpSpawnInput(resolved, "/work", {
      https_proxy: "http://127.0.0.1:7893",
    });
    assert.equal(proxied.env?.NODE_USE_ENV_PROXY, "1");
    const optedOut = buildZcodeAcpSpawnInput(resolved, "/work", {
      HTTPS_PROXY: "http://127.0.0.1:7893",
      NODE_USE_ENV_PROXY: "0",
    });
    assert.equal(optedOut.env?.NODE_USE_ENV_PROXY, "0");
    const direct = buildZcodeAcpSpawnInput(resolved, "/work", { PATH: "/usr/bin" });
    assert.equal(direct.env?.NODE_USE_ENV_PROXY, undefined);
  });

  it("rewrites TodoWrite tool calls into live ACP plan updates and suppresses raw tool rows", () => {
    const transform = makeZcodeTodoWritePlans();
    const sessionId = "zcode-sess-1";

    const firstStart: EffectAcpSchema.SessionNotification = {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: 'TodoWrite: {"todos":[...]}',
        kind: "other",
        status: "in_progress",
        rawInput: {
          todos: [
            { content: "Inspect logs", status: "done", priority: "high" },
            { content: "Implement fix", status: "running", priority: "low" },
            { content: "Dropped step", status: "canceled" },
          ],
        },
        _meta: { claudeCode: { toolName: "TodoWrite" } },
      },
    };
    assert.deepEqual(transform(firstStart), {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect logs", priority: "high", status: "completed" },
          { content: "Implement fix", priority: "low", status: "in_progress" },
          { content: "Dropped step", priority: "medium", status: "cancelled" },
        ],
      },
    });

    assert.isUndefined(
      transform({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          rawOutput: JSON.stringify({
            todos: [
              { content: "Inspect logs", status: "completed", priority: "high" },
              { content: "Implement fix", status: "in_progress", priority: "low" },
              { content: "Dropped step", status: "cancelled", priority: "medium" },
            ],
          }),
          _meta: { claudeCode: { toolName: "TodoWrite" } },
        },
      }),
    );

    assert.isUndefined(
      transform({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-2",
          title: "TodoWrite",
          kind: "other",
          status: "pending",
        },
      }),
    );
    assert.deepEqual(
      transform({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-2",
          status: "completed",
          rawOutput: JSON.stringify({
            todos: [{ content: "Verify tests", status: "in_progress", priority: "high" }],
          }),
        },
      }),
      {
        sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Verify tests", priority: "high", status: "in_progress" }],
        },
      },
    );

    assert.deepEqual(
      transform({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-3",
          title: "TodoWrite: {}",
          kind: "other",
          status: "completed",
          rawInput: { todos: [] },
        },
      }),
      {
        sessionId,
        update: { sessionUpdate: "plan", entries: [] },
      },
    );

    assert.isUndefined(
      transform({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-4",
          title: "TodoWrite",
          kind: "other",
          status: "failed",
          rawInput: { todos: [{ content: "Should not emit", status: "pending" }] },
          _meta: { claudeCode: { toolName: "TodoWrite" } },
        },
      }),
    );

    const readTool: EffectAcpSchema.SessionNotification = {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-read",
        title: "TodoWrite: decoy title",
        kind: "read",
        status: "completed",
        _meta: { claudeCode: { toolName: "Read" } },
      },
    };
    assert.deepEqual(transform(readTool), readTool);
  });

  it("reprojects completed MCP tool errors as failed and leaves ordinary output completed", () => {
    const sessionId = "zcode-sess-mcp";
    const textBlock = (text: string): EffectAcpSchema.ToolCallContent => ({
      type: "content",
      content: { type: "text", text },
    });
    const failed: ReadonlyArray<
      Extract<
        EffectAcpSchema.SessionUpdate,
        { readonly sessionUpdate: "tool_call" | "tool_call_update" }
      >
    > = [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-prefix",
        status: "completed",
        rawOutput: 'MCP tool returned an error:\n{"error":"CONNECTION_NOT_FOUND"}',
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-content",
        status: "completed",
        content: [textBlock("  mcp tool returned an error: safe-data is not connected")],
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-isError",
        status: "completed",
        rawOutput: { isError: true },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-is_error",
        status: "completed",
        rawOutput: { is_error: true },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-json-flag",
        status: "completed",
        rawOutput: '{"isError":true,"content":[{"type":"text","text":"denied"}]}',
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-json-text",
        status: "completed",
        rawOutput: '[{"type":"text","text":"MCP tool returned an error: denied"}]',
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call-blocks",
        title: "safe-data.db_schema",
        kind: "other",
        status: "completed",
        rawOutput: [{ type: "text", text: "MCP tool returned an error: unavailable" }],
      },
    ];
    for (const update of failed) {
      assert.deepEqual(normalizeZcodeMcpToolError({ sessionId, update }), {
        sessionId,
        update: { ...update, status: "failed" },
      });
    }

    const untouched: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-error-word",
        status: "completed",
        rawOutput: "Error: cannot read properties of undefined",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-mid-text",
        status: "completed",
        rawOutput: "Retried after: MCP tool returned an error: earlier attempt",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-json-error",
        status: "completed",
        rawOutput: '{"error":"CONNECTION_NOT_FOUND"}',
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-flag-off",
        status: "completed",
        rawOutput: { isError: false },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-content",
        status: "completed",
        content: [textBlock("TypeError: fetch failed")],
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-running",
        status: "in_progress",
        rawOutput: "MCP tool returned an error: not final yet",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "keep-failed",
        status: "failed",
        rawOutput: "MCP tool returned an error: already failed",
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "MCP tool returned an error: the agent quotes the bridge" },
      },
    ];
    untouched.forEach((update, index) => {
      const notification: EffectAcpSchema.SessionNotification = { sessionId, update };
      assert.strictEqual(normalizeZcodeMcpToolError(notification), notification, `row ${index}`);
    });
  });
});

const zcodePromptPeer = String.raw`
  import { createInterface } from "node:readline";

  const failure = process.argv[1];
  let attempts = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    let reply;
    switch (method) {
      case "initialize":
        reply = { result: { protocolVersion: 1 } };
        break;
      case "session/new":
        reply = { result: { sessionId: "zcode-lazy-session" } };
        break;
      case "session/prompt":
        attempts += 1;
        reply = failure === "transient" && attempts > 1
          ? { result: { stopReason: "end_turn" } }
          : { error: {
              code: -32603,
              message: "Internal error",
              data: { details: failure === "unrelated"
                ? "zcode send failed: Plugin seed sources changed"
                : "zcode create failed: Plugin seed sources changed" },
            } };
        break;
      default:
        reply = { error: { code: -32601, message: "Method not found" } };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
  }
`;

it.live.each([
  { failure: "transient", completes: true, promptAttempts: 2 },
  { failure: "persistent", completes: false, promptAttempts: 2 },
  { failure: "unrelated", completes: false, promptAttempts: 1 },
])("handles a $failure ZCode startup error", ({ failure, completes, promptAttempts }) =>
  Effect.gen(function* () {
    const requests: AcpSessionRequestLogEvent[] = [];
    const cwd = import.meta.dirname;
    const mcpServers = [{ name: "fixture", command: process.execPath, args: [], env: [] }];
    const runtime = yield* makeZcodeAcpRuntime({
      cwd,
      clientInfo: { name: "t3-code", version: "0.0.0" },
      mcpServers,
      resolved: {
        bridgeCommand: process.execPath,
        bridgeArgs: ["--input-type=module", "-e", zcodePromptPeer, failure],
        cliBinaryPath: undefined,
        builtinProviderConfigFile: undefined,
        personalProviderConfigFile: undefined,
      },
      requestLogger: (event) =>
        Effect.sync(() => {
          if (event.status === "started") requests.push(event);
        }),
    });
    yield* runtime.start();
    const prompt = [
      { type: "text", text: "Act as the research sub-agent for this task." },
    ] as const;
    const response = runtime.prompt({ prompt });
    if (completes) {
      assert.equal((yield* response).stopReason, "end_turn");
    } else {
      const error = yield* Effect.flip(response);
      assert.instanceOf(error, EffectAcpErrors.AcpRequestError);
    }
    assert.deepEqual(
      requests.filter((request) => request.method === "session/new").map(({ payload }) => payload),
      [{ cwd, mcpServers }],
    );
    assert.deepEqual(
      requests
        .filter((request) => request.method === "session/prompt")
        .map(({ payload }) => payload),
      Array.from({ length: promptAttempts }, () => ({ sessionId: "zcode-lazy-session", prompt })),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeCrypto.layerSecureRandom),
  ),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP")),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);

it.layer(layerTest)("ZCode path resolution and driver", (it) => {
  it.effect("falls back to PATH zcode-acp-server and picks highest-revision builtin table", () =>
    Effect.gen(function* () {
      const home = "/home/tester";
      const releaseDir = `${home}/.zcode/server/releases/4.0.0-linux-x64`;
      const activeTable = `${home}/.zcode/v2/runtime/provider/linux-x86_64/4.0.0/endpoint-abc/zcode-builtin.json`;
      const bundledTable = `${home}/.zcode/v2/runtime/provider/bundled/zcode-builtin.json`;
      const fs = makeMemoryFs({
        [`${home}/.local/share/zcode-acp-0.95.1/zcode-acp-wsl.sh`]: "#!/usr/bin/env bash\n",
        [`${home}/.zcode/server/current.json`]: JSON.stringify({ releaseDir }),
        [`${releaseDir}/runtime/zcode.cjs`]: "",
        [bundledTable]: JSON.stringify({ revision: 44 }),
        [activeTable]: JSON.stringify({ revision: 48 }),
      });
      const resolved = yield* resolveZcodePaths({
        settings: decodeSettings({}),
        environment: {},
        homeDirectory: home,
        platform: "linux",
        nodeExecutable: "/usr/local/bin/node",
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer));

      assert.equal(resolved.bridgeCommand, "zcode-acp-server");
      assert.deepEqual(resolved.bridgeArgs, []);
      assert.equal(resolved.cliBinaryPath, `${releaseDir}/runtime/zcode.cjs`);
      assert.equal(resolved.builtinProviderConfigFile, activeTable);
      assert.equal(resolved.personalProviderConfigFile, `${home}/.zcode/v2/provider_config.json`);

      const envOverride = yield* resolveZcodePaths({
        settings: decodeSettings({}),
        environment: { T3CODE_ZCODE_BRIDGE_PATH: "/opt/zcode/custom-bridge.js" },
        homeDirectory: home,
        platform: "linux",
        nodeExecutable: "/usr/local/bin/node",
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer));
      assert.equal(envOverride.bridgeCommand, "/usr/local/bin/node");
      assert.deepEqual(envOverride.bridgeArgs, ["/opt/zcode/custom-bridge.js"]);

      const settingsWin = yield* resolveZcodePaths({
        settings: decodeSettings({ bridgePath: "/usr/local/bin/custom-zcode-acp" }),
        environment: { T3CODE_ZCODE_BRIDGE_PATH: "/opt/zcode/custom-bridge.js" },
        homeDirectory: home,
        platform: "linux",
        nodeExecutable: "/usr/local/bin/node",
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer));
      assert.equal(settingsWin.bridgeCommand, "/usr/local/bin/custom-zcode-acp");
      assert.deepEqual(settingsWin.bridgeArgs, []);

      const spawn = buildZcodeAcpSpawnInput(resolved, "/work", { PATH: "/usr/bin" });
      assert.equal(spawn.env?.ZCODE_BIN, `${releaseDir}/runtime/zcode.cjs`);
      assert.equal(spawn.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, activeTable);
      assert.equal(
        spawn.env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,
        `${home}/.zcode/v2/provider_config.json`,
      );
    }),
  );

  it.effect("uses the installed desktop CLI fallback on macOS and Windows", () =>
    Effect.gen(function* () {
      const desktopPaths = [
        ["darwin", "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"],
        ["win32", "/LocalAppData/Programs/ZCode/resources/glm/zcode.cjs"],
      ] as const;
      const fs = makeMemoryFs(Object.fromEntries(desktopPaths.map(([, path]) => [path, ""])));
      for (const [platform, cli] of desktopPaths) {
        const resolved = yield* resolveZcodePaths({
          settings: decodeSettings({}),
          environment: { LOCALAPPDATA: "/LocalAppData" },
          homeDirectory: "/home/tester",
          platform,
          nodeExecutable: "/usr/local/bin/node",
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer));
        assert.equal(resolved.cliBinaryPath, cli);
      }
    }),
  );

  it.effect(
    "uses resolveNodeExecutable rather than process.execPath for JS bridges in packaged mode",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({
          enabled: true,
          bridgePath: "/opt/zcode-acp/dist/cli.js",
        });

        const status = yield* checkZcodeProviderStatus(settings, { PATH: "" }).pipe(
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.ExecutablePath, "/opt/T3Code/t3"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/tester"),
        );
        assert.equal(status.status, "error");
        assert.isFalse(status.installed);
        assert.include(status.message ?? "", "ZCode requires Node.js");

        const createError = yield* makeZcodeAdapterV2Driver()
          .create({
            instanceId: ProviderInstanceId.make("zcode-sea"),
            displayName: undefined,
            enabled: true,
            config: settings,
            environment: [],
          })
          .pipe(
            Effect.provideService(HostProcess.IsExecutable, true),
            Effect.provideService(HostProcess.ExecutablePath, "/opt/T3Code/t3"),
            Effect.provideService(HostProcess.Environment, { PATH: "" }),
            Effect.provideService(HostProcess.HomeDirectory, "/home/tester"),
            Effect.flip,
          );
        assert.include(createError.detail, "ZCode requires Node.js");
      }),
  );

  it.effect("runs JS bridge paths via node and keeps disabled driver passive", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveZcodePaths({
        settings: decodeSettings({ bridgePath: "/opt/zcode-acp/dist/cli.js" }),
        environment: {},
        homeDirectory: "/home/tester",
        platform: "linux",
        nodeExecutable: "/usr/local/bin/node",
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, makeMemoryFs({})),
        Effect.provide(Path.layer),
      );
      assert.equal(resolved.bridgeCommand, "/usr/local/bin/node");
      assert.deepEqual(resolved.bridgeArgs, ["/opt/zcode-acp/dist/cli.js"]);

      const instance = yield* ZcodeDriver.create({
        instanceId: ProviderInstanceId.make("zcode-disabled"),
        displayName: undefined,
        enabled: false,
        environment: [],
        config: decodeSettings({}),
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/tester"));
      const snapshot = yield* instance.snapshot.refresh;
      assert.isFalse(snapshot.installed);
      assert.equal(snapshot.status, "disabled");
      assert.include(snapshot.message ?? "", "disabled");
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves package-managed one-click update capabilities for npm-global zcode-acp-server and enriches versionAdvisory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-maint-" });
        const npmPrefix = path.join(tempDir, "npm-global");
        const binDir = path.join(npmPrefix, "bin");
        const pkgDir = path.join(npmPrefix, "lib", "node_modules", "zcode-acp-server");
        const cliDir = path.join(pkgDir, "dist");
        const cliPath = path.join(cliDir, "cli.js");
        const binPath = path.join(binDir, "zcode-acp-server");
        const customBinPath = path.join(tempDir, "custom-zcode-acp");
        const fakeNpmPath = path.join(binDir, "npm");

        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(cliDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
        );
        const peerCli = [
          `#!${process.execPath}`,
          'import { createInterface } from "node:readline";',
          "for await (const line of createInterface({ input: process.stdin })) {",
          "  const { id, method } = JSON.parse(line);",
          "  if (id === undefined) continue;",
          '  if (method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "zcode-acp-server", version: "0.95.1" } } }) + "\\n");',
          '  } else if (method === "session/new") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "zcode-maint-sess" } }) + "\\n");',
          "  } else {",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\\n");',
          "  }",
          "}",
        ].join("\n");
        const fakeNpm = [
          `#!${process.execPath}`,
          'process.stdout.write(JSON.stringify({ "zcode-acp-server": { current: "0.95.1", wanted: "0.118.5", latest: "0.118.5" } }));',
          "process.exit(1);",
        ].join("\n");
        yield* fs.writeFileString(cliPath, peerCli);
        yield* fs.chmod(cliPath, 0o755);
        yield* fs.symlink(cliPath, binPath);
        yield* fs.writeFileString(customBinPath, peerCli);
        yield* fs.chmod(customBinPath, 0o755);
        yield* fs.writeFileString(fakeNpmPath, fakeNpm);
        yield* fs.chmod(fakeNpmPath, 0o755);

        const customCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          ZcodeMaintenanceResolver,
          { binaryPath: customBinPath, env: { PATH: binDir } },
        );
        assert.isNull(customCapabilities.update);
        assert.equal(customCapabilities.packageName, "zcode-acp-server");

        const npmCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          ZcodeMaintenanceResolver,
          { binaryPath: "zcode-acp-server", env: { PATH: binDir } },
        );
        assert.isNotNull(npmCapabilities.update);
        assert.equal(npmCapabilities.update?.executable, "npm");
        assert.include(npmCapabilities.update?.args ?? [], "zcode-acp-server@latest");
        assert.include(npmCapabilities.update?.command ?? "", "--allow-scripts=zcode-acp-server");

        const instance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode-upgradable"),
          displayName: undefined,
          enabled: true,
          environment: [],
          config: decodeSettings({}),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: binDir, HOME: tempDir }),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        assert.isNotNull(capabilities.update);
        assert.equal(capabilities.update?.executable, "npm");

        const refreshed = yield* instance.snapshot.refresh;
        assert.isTrue(refreshed.installed);
        assert.equal(refreshed.status, "ready");
        assert.equal(refreshed.version, "0.95.1");
        assert.equal(refreshed.versionAdvisory?.status, "behind_latest");
        assert.equal(refreshed.versionAdvisory?.latestVersion, "0.118.5");
        assert.isTrue(refreshed.versionAdvisory?.canUpdate);
        assert.isTrue(refreshed.versionAdvisory?.canInstallVersion);
        assert.include(refreshed.versionAdvisory?.updateCommand ?? "", "zcode-acp-server@latest");
      }),
  );

  it.effect(
    "projects live TodoWrite progress as todo_list without tool rows and injects task reporting instructions once",
    () =>
      Effect.gen(function* () {
        const capturedPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
        const peerScript = String.raw`
          import { createInterface } from "node:readline";

          let turn = 0;
          const sendNotification = (update) => {
            process.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: { sessionId: "zcode-todo-session", update },
              }) + "\n",
            );
          };

          for await (const line of createInterface({ input: process.stdin })) {
            const { id, method } = JSON.parse(line);
            if (id === undefined) continue;
            if (method === "initialize") {
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\n");
            } else if (method === "session/new") {
              process.stdout.write(
                JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "zcode-todo-session" } }) + "\n",
              );
            } else if (method === "session/prompt") {
              turn += 1;
              if (turn === 1) {
                sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "todo-1",
                  title: 'TodoWrite: {"todos":[]}',
                  kind: "other",
                  status: "in_progress",
                  rawInput: {
                    todos: [
                      { content: "Inspect adapter", status: "in_progress", priority: "high" },
                      { content: "Run tests", status: "pending", priority: "medium" },
                    ],
                  },
                  _meta: { claudeCode: { toolName: "TodoWrite" } },
                });
                sendNotification({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "todo-1",
                  status: "completed",
                  rawOutput: JSON.stringify({
                    todos: [
                      { content: "Inspect adapter", status: "in_progress", priority: "high" },
                      { content: "Run tests", status: "pending", priority: "medium" },
                    ],
                  }),
                  _meta: { claudeCode: { toolName: "TodoWrite" } },
                });
                sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "todo-2",
                  title: 'TodoWrite: {"todos":[]}',
                  kind: "other",
                  status: "in_progress",
                  rawInput: {
                    todos: [
                      { content: "Inspect adapter", status: "completed", priority: "high" },
                      { content: "Run tests", status: "completed", priority: "medium" },
                    ],
                  },
                  _meta: { claudeCode: { toolName: "TodoWrite" } },
                });
                sendNotification({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "todo-2",
                  status: "completed",
                  _meta: { claudeCode: { toolName: "TodoWrite" } },
                });
              }
              sendNotification({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: turn === 1 ? "first done" : "second done" },
              });
              process.stdout.write(
                JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\n",
              );
            } else {
              process.stdout.write(
                JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\n",
              );
            }
          }
        `;
        const instanceId = ProviderInstanceId.make("zcode-todo-test");
        const threadId = ThreadId.make("thread-zcode-todo");
        const resolved = {
          bridgeCommand: process.execPath,
          bridgeArgs: ["--input-type=module", "-e", peerScript],
          cliBinaryPath: undefined,
          builtinProviderConfigFile: undefined,
          personalProviderConfigFile: undefined,
        };
        const adapter = yield* makeZcodeAdapterV2({
          instanceId,
          resolved,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeZcodeAcpRuntime({
              ...input,
              resolved,
              environment: {},
            }).pipe(
              Effect.map((runtime) => ({
                ...runtime,
                prompt: (payload, promptOptions) => {
                  capturedPrompts.push(payload.prompt);
                  return runtime.prompt(payload, promptOptions);
                },
              })),
            ),
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: import.meta.dirname,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-zcode-todo"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const makeTurnInput = (ordinal: number, text: string) => ({
          appThread: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            id: threadId,
            projectId: ProjectId.make("project-zcode-todo"),
            title: "ZCode TodoWrite",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: import.meta.dirname,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run-zcode-todo-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt-zcode-todo-${ordinal}`),
          rootNodeId: NodeId.make(`node-zcode-todo-${ordinal}`),
          providerThread,
          message: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            messageId: MessageId.make(`message-zcode-todo-${ordinal}`),
            text,
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        yield* session.startTurn(makeTurnInput(1, "Investigate and fix"));
        const firstEvents = Array.from(
          yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );

        const toolRows = firstEvents.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? [event.turnItem.toolName]
            : [],
        );
        assert.deepEqual(toolRows, []);

        const plans = firstEvents.flatMap((event) =>
          event.type === "plan.updated" && event.plan.kind === "todo_list"
            ? [event.plan.steps.map((step) => [step.text, step.status])]
            : [],
        );
        assert.deepEqual(plans, [
          [
            ["Inspect adapter", "running"],
            ["Run tests", "pending"],
          ],
          [
            ["Inspect adapter", "completed"],
            ["Run tests", "completed"],
          ],
        ]);

        yield* session.startTurn(makeTurnInput(2, "Quick follow-up"));
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const promptText = (blocks: ReadonlyArray<EffectAcpSchema.ContentBlock>) =>
          blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
        assert.equal(capturedPrompts.length, 2);
        assert.include(promptText(capturedPrompts[0]!), "<task_progress_reporting>");
        assert.include(promptText(capturedPrompts[0]!), "`TodoWrite`");
        assert.notInclude(promptText(capturedPrompts[1]!), "<task_progress_reporting>");
      }),
  );
});
