import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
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
  resolveZcodePaths,
  zcodeApprovalOptions,
  zcodeModeValue,
  zcodePermissionDisposition,
} from "./acpSupport.ts";
import { zcodePromptFailure } from "./adapter.ts";
import { ZcodeDriver } from "./driver.ts";
import { isIncompatibleZcodeBridgeVersion, zcodeModelsFromConfigOptions } from "./status.ts";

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

  it("classifies quota errors as usage_limit", () => {
    const quota = zcodePromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        method: "session/prompt",
        errorMessage: "1005 exceed quota limit",
      }),
    );
    assert.equal(quota.class, "usage_limit");
    const generic = zcodePromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        method: "session/prompt",
        errorMessage: "connection reset",
      }),
    );
    assert.equal(generic.class, "provider_error");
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
  it.effect("auto-detects local patched bridge and picks highest-revision builtin table", () =>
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

      assert.equal(
        resolved.bridgeCommand,
        `${home}/.local/share/zcode-acp-0.95.1/zcode-acp-wsl.sh`,
      );
      assert.deepEqual(resolved.bridgeArgs, []);
      assert.equal(resolved.cliBinaryPath, `${releaseDir}/runtime/zcode.cjs`);
      assert.equal(resolved.builtinProviderConfigFile, activeTable);
      assert.equal(resolved.personalProviderConfigFile, `${home}/.zcode/v2/provider_config.json`);

      const spawn = buildZcodeAcpSpawnInput(resolved, "/work", { PATH: "/usr/bin" });
      assert.equal(spawn.env?.ZCODE_BIN, `${releaseDir}/runtime/zcode.cjs`);
      assert.equal(spawn.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, activeTable);
      assert.equal(
        spawn.env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,
        `${home}/.zcode/v2/provider_config.json`,
      );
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
