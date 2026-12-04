import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { AcpSessionRequestLogEvent } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import { ZcodeSettings } from "../settings.ts";
import {
  buildZcodeAcpSpawnInput,
  makeZcodeAcpRuntime,
  resolveZcodePaths,
  zcodeApprovalOptions,
  zcodeModeValue,
  zcodePermissionDisposition,
} from "./acpSupport.ts";
import { makeZcodeAdapterV2Driver, zcodePromptFailure } from "./adapter.ts";
import { ZcodeDriver } from "./driver.ts";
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
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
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
});
