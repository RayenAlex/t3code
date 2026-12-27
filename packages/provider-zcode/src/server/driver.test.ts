import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AcpSessionRequestLogEvent } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  createProviderVersionAdvisory,
  makeTargetedProviderUpdateAction,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceResolutionContext,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { collectLimitNotices } from "@t3tools/shared/usageLimits";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
import { ZcodeDriver } from "./driver.ts";
import {
  resolveZcodeMaintenanceCapabilitiesEffect,
  ZcodeMaintenanceResolver,
} from "./maintenance.ts";
import {
  checkZcodeProviderStatus,
  isIncompatibleZcodeBridgeVersion,
  zcodeModelsFromConfigOptions,
} from "./status.ts";
import { parseZcodeQuotaStatus, probeZcodeUsageLimits } from "./usageLimits.ts";

const decodeSettings = Schema.decodeUnknownSync(ZcodeSettings);
const QUOTA_CHECKED_AT = "2026-12-26T12:00:00.000Z";

const quotaWindowReadings = (limits: ServerProviderUsageLimits | undefined) =>
  limits?.windows.map((window) => [window.id, window.usedPercent] as const);

const quotaStatusWithGlm = (glm: Record<string, unknown>) => ({
  pools: [
    glm,
    {
      poolId: "opencode",
      label: "Opencode Go",
      state: "available",
      meters: [{ meterId: "rolling", label: "5h", usedPercent: 91, window: "PT5H", status: "ok" }],
    },
    {
      poolId: "ollama",
      label: "Ollama Cloud",
      state: "available",
      meters: [{ meterId: "weekly", label: "Week", usedPercent: 55, window: "P7D", status: "ok" }],
    },
    {
      poolId: "zcode",
      label: "ZCode Start Plan",
      state: "available",
      meters: [{ meterId: "start_tokens", usedPercent: 3, unit: "tokens", status: "ok" }],
    },
    {
      poolId: "antigravity:Gemini",
      label: "Gemini",
      state: "available",
      meters: [
        { meterId: "gemini_5h", label: "5h", usedPercent: 70, window: "PT5H", status: "ok" },
      ],
    },
  ],
});

const glmQuota = (used5h: number, usedWeek: number) =>
  quotaStatusWithGlm({
    poolId: "glm",
    label: "GLM Coding Plan",
    description: "Lite",
    state: "available",
    meters: [
      { meterId: "token_5h", label: "5h", usedPercent: used5h, window: "PT5H", status: "ok" },
      { meterId: "token_week", label: "Week", usedPercent: usedWeek, window: "P7D", status: "ok" },
      { meterId: "mcp", label: "MCP", usedPercent: 40, status: "ok" },
    ],
  });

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

describe("ZCode usage limits", () => {
  const noPlanLimits = {
    checkedAt: QUOTA_CHECKED_AT,
    windows: [],
    unavailable: { reason: "unsupported" },
  } satisfies ServerProviderUsageLimits;
  const failedProbe = {
    checkedAt: QUOTA_CHECKED_AT,
    windows: [],
    unavailable: {
      reason: "probeFailed",
      message: "ZCode returned an unreadable usage response.",
    },
  } satisfies ServerProviderUsageLimits;
  const glmWith = (meters: unknown) => [{ poolId: "glm", meters }];

  it("keeps only the GLM Coding Plan 5h and Week windows from quota/status", () => {
    const limits = parseZcodeQuotaStatus(
      quotaStatusWithGlm({
        poolId: "glm",
        label: "GLM Coding Plan",
        description: "Lite",
        state: "available",
        meters: [
          {
            meterId: "token_week",
            label: "Week",
            usedPercent: 12.5,
            window: "P7D",
            resetsAt: "2026-12-28T02:00:00.000Z",
            status: "ok",
          },
          {
            meterId: "token_5h",
            label: "5h",
            usedPercent: 140,
            window: "PT5H",
            resetsAt: "2026-12-26T14:00:00.000Z",
            status: "exceeded",
          },
          { meterId: "mcp", label: "MCP", usedPercent: 40, used: 40, limit: 100, status: "ok" },
          { meterId: "TIME_LIMIT", label: "Time limit", usedPercent: 50, status: "ok" },
          { meterId: "token_month", label: "Month", usedPercent: 7, window: "P1M", status: "ok" },
          { meterId: "future_meter", label: "Future", usedPercent: 0, status: "ok" },
        ],
      }),
      QUOTA_CHECKED_AT,
    );
    assert.deepStrictEqual(limits, {
      checkedAt: QUOTA_CHECKED_AT,
      windows: [
        {
          id: "token_5h",
          kind: "session",
          label: "5h",
          usedPercent: 100,
          resetsAt: "2026-12-26T14:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "token_week",
          kind: "weekly",
          label: "Week",
          usedPercent: 12.5,
          resetsAt: "2026-12-28T02:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
      plan: "Lite",
    });
  });

  it.each([
    {
      subject: "an MCP meter carrying a week window",
      meters: [{ meterId: "mcp", label: "MCP", usedPercent: 10, window: "P7D" }],
    },
    {
      subject: "a time limit carrying a 5h window",
      meters: [{ meterId: "TIME_LIMIT", usedPercent: 10, window: "PT5H" }],
    },
    {
      subject: "a duplicated token_5h next to an MCP 5h meter",
      meters: [
        { meterId: "token_5h", usedPercent: 10 },
        { meterId: "token_5h", usedPercent: 70 },
        { meterId: "mcp", usedPercent: 30, window: "PT5H" },
      ],
    },
  ])("never fabricates a 5h or Week window from $subject", ({ meters }) => {
    assert.deepStrictEqual(
      parseZcodeQuotaStatus(quotaStatusWithGlm({ poolId: "glm", meters }), QUOTA_CHECKED_AT),
      noPlanLimits,
    );
  });

  it("reads a token_5h meter by its id even when it carries another window length", () => {
    const limits = parseZcodeQuotaStatus(
      quotaStatusWithGlm({
        poolId: "glm",
        meters: [{ meterId: "token_5h", usedPercent: 38, window: "P7D" }],
      }),
      QUOTA_CHECKED_AT,
    );
    assert.deepStrictEqual(quotaWindowReadings(limits), [["token_5h", 38]]);
  });

  it("keeps only ISO reset times and never shows a meter without a percentage", () => {
    const limits = parseZcodeQuotaStatus(
      quotaStatusWithGlm({
        poolId: "glm",
        description: "  ",
        meters: [
          { meterId: "token_5h", usedPercent: -4, resetsAt: "not-a-date" },
          { meterId: "token_week", usedPercent: 20, resetsAt: null },
        ],
      }),
      QUOTA_CHECKED_AT,
    );
    assert.deepStrictEqual(limits, {
      checkedAt: QUOTA_CHECKED_AT,
      windows: [
        { id: "token_5h", kind: "session", label: "5h", usedPercent: 0, windowDurationMins: 300 },
        {
          id: "token_week",
          kind: "weekly",
          label: "Week",
          usedPercent: 20,
          windowDurationMins: 10080,
        },
      ],
    });

    const resetsAt = (value: unknown) =>
      parseZcodeQuotaStatus(
        { pools: glmWith([{ meterId: "token_5h", usedPercent: 38, resetsAt: value }]) },
        QUOTA_CHECKED_AT,
      ).windows[0]?.resetsAt;
    for (const unreadable of [0, "0", "not-a-date", null, "2026-12-26", "2026-13-45T99:99:99Z"]) {
      assert.isUndefined(resetsAt(unreadable), String(unreadable));
    }
    assert.strictEqual(resetsAt("2026-12-26T14:00:00.000Z"), "2026-12-26T14:00:00.000Z");
    assert.strictEqual(resetsAt("2026-12-26T14:00:00Z"), "2026-12-26T14:00:00.000Z");
    assert.strictEqual(resetsAt("2026-12-26T22:00:00+08:00"), "2026-12-26T14:00:00.000Z");
  });

  it("ignores malformed pools and meters that are not the GLM Coding Plan windows", () => {
    const limits = parseZcodeQuotaStatus(
      {
        pools: [
          { poolId: "opencode", meters: null },
          { poolId: "ollama", meters: [{ meterId: "weekly", usedPercent: null }] },
          null,
          "junk",
          {
            poolId: "glm",
            description: "max",
            meters: [
              { meterId: "token_5h", usedPercent: 38, window: "PT5H" },
              { meterId: "mcp", usedPercent: null },
              null,
              { usedPercent: 5 },
            ],
          },
          {
            poolId: "antigravity:Gemini Models",
            meters: [{ meterId: "gemini-5h", usedPercent: 1 }],
          },
        ],
      },
      QUOTA_CHECKED_AT,
    );
    assert.deepStrictEqual(limits, {
      checkedAt: QUOTA_CHECKED_AT,
      windows: [
        { id: "token_5h", kind: "session", label: "5h", usedPercent: 38, windowDurationMins: 300 },
      ],
      plan: "max",
    });
  });

  it("reports no plan limits, without a notice, while there is no GLM Coding Plan to show", () => {
    for (const response of [
      { pools: [] },
      {
        pools: [
          {
            poolId: "zcode",
            label: "ZCode Start Plan",
            state: "unavailable",
            description: "unavailable",
            meters: [],
          },
        ],
      },
      quotaStatusWithGlm({
        poolId: "glm",
        state: "unavailable",
        description: "no active plan",
        meters: [],
      }),
      quotaStatusWithGlm({
        poolId: "glm",
        meters: [{ meterId: "mcp", label: "MCP", usedPercent: 40 }],
      }),
      quotaStatusWithGlm({
        poolId: "glm",
        meters: [{ meterId: "token_5h", label: "5h", window: "PT5H" }],
      }),
    ]) {
      assert.deepStrictEqual(parseZcodeQuotaStatus(response, QUOTA_CHECKED_AT), noPlanLimits);
    }
  });

  it.each([
    { description: "sign in required", message: "Sign in to ZCode to see GLM Coding Plan usage." },
    {
      description: "rate limited, try again later",
      message: "ZCode rate-limited the usage check. Try again later.",
    },
    { description: "unavailable", message: "Could not read ZCode GLM Coding Plan usage." },
  ])(
    "reports an unavailable GLM pool ($description) as a failed probe",
    ({ description, message }) => {
      assert.deepStrictEqual(
        parseZcodeQuotaStatus(
          quotaStatusWithGlm({ poolId: "glm", state: "unavailable", description, meters: [] }),
          QUOTA_CHECKED_AT,
        ),
        {
          checkedAt: QUOTA_CHECKED_AT,
          windows: [],
          unavailable: { reason: "probeFailed", message },
        },
      );
    },
  );

  it("reports a malformed quota/status payload as a failed probe", () => {
    for (const response of [
      undefined,
      {},
      { pools: "none" },
      { pools: [{ poolId: "glm" }] },
      { pools: [{ poolId: "glm", meters: "PT5H" }] },
      { pools: [{ poolId: "glm", state: 7, meters: [] }] },
      { pools: [...glmWith([]), ...glmWith([])] },
      { pools: [...glmWith([{ meterId: "token_5h", usedPercent: 62 }]), ...glmWith([])] },
      // A JSON number too large for 64-bit floating point reaches the parser as Infinity.
      ...[null, "62%", Number.NaN, Number.POSITIVE_INFINITY, JSON.parse("1e999")].map(
        (usedPercent) => ({ pools: glmWith([{ meterId: "token_5h", usedPercent }]) }),
      ),
    ]) {
      assert.deepStrictEqual(parseZcodeQuotaStatus(response, QUOTA_CHECKED_AT), failedProbe);
    }
  });
});

const zcodeQuotaPeer = (logPath: string, replyPath: string) =>
  [
    'import { appendFileSync, readFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const { id, method } = JSON.parse(line);",
    "  if (id === undefined) continue;",
    `  appendFileSync(${JSON.stringify(logPath)}, method + "\\n");`,
    "  let reply;",
    '  if (method === "initialize") {',
    '    reply = { result: { protocolVersion: 1, agentInfo: { name: "zcode-acp-server", version: "0.120.0" }, agentCapabilities: { quota: {} } } };',
    '  } else if (method === "session/new") {',
    `    const failing = JSON.parse(readFileSync(${JSON.stringify(replyPath)}, "utf8")).session === "error";`,
    "    reply = failing",
    '      ? { error: { code: -32603, message: "Internal error" } }',
    '      : { result: { sessionId: "zcode-quota-session" } };',
    '  } else if (method === "quota/status") {',
    `    const script = JSON.parse(readFileSync(${JSON.stringify(replyPath)}, "utf8"));`,
    "    reply =",
    '      script.kind === "unsupported"',
    '        ? { error: { code: -32601, message: "Method not found" } }',
    '        : script.kind === "error"',
    '          ? { error: { code: -32603, message: "Internal error" } }',
    "          : { result: script.response };",
    "  } else {",
    '    reply = { error: { code: -32601, message: "Method not found" } };',
    "  }",
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\\n");',
    "}",
  ].join("\n");

interface QuotaPeerScript {
  readonly kind?: "unsupported" | "error";
  readonly response?: unknown;
  readonly session?: "error";
}

const makeQuotaPeer = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-quota-" });
  const logPath = path.join(tempDir, "requests.log");
  const replyPath = path.join(tempDir, "quota.json");
  yield* fs.writeFileString(path.join(tempDir, "peer.mjs"), zcodeQuotaPeer(logPath, replyPath));
  return {
    tempDir,
    settings: decodeSettings({ enabled: true, bridgePath: path.join(tempDir, "peer.mjs") }),
    answer: (script: QuotaPeerScript) => fs.writeFileString(replyPath, JSON.stringify(script)),
    requests: fs.readFileString(logPath).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((log) => log.split("\n").filter(Boolean)),
    ),
  };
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

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "offers in-place --prefix updates for dedicated local ZCode bridge directories and keeps unsafe node_modules manual",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-local-prefix-" });
        const prefix = path.join(tempDir, "local", "share", "zcode-acp-0.95.1");
        const pkgDir = path.join(prefix, "node_modules", "zcode-acp-server");
        const cliPath = path.join(pkgDir, "dist", "cli.js");
        const binDir = path.join(tempDir, "bin");
        const binPath = path.join(binDir, "zcode-acp-server");
        const npmPath = path.join(binDir, "npm");
        const wrapperPath = path.join(prefix, "zcode-acp-wsl.sh");
        const emptyBinDir = path.join(tempDir, "empty-bin");
        const projectDir = path.join(tempDir, "my-app");
        const projectCli = path.join(
          projectDir,
          "node_modules",
          "zcode-acp-server",
          "dist",
          "cli.js",
        );
        const pnpmCli = path.join(
          projectDir,
          "node_modules",
          ".pnpm",
          "zcode-acp-server@0.95.1",
          "node_modules",
          "zcode-acp-server",
          "dist",
          "cli.js",
        );

        for (const dir of [path.dirname(cliPath), binDir, emptyBinDir]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        yield* fs.writeFileString(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
        );
        yield* fs.writeFileString(cliPath, "#!/usr/bin/env node\n");
        yield* fs.chmod(cliPath, 0o755);
        yield* fs.symlink(cliPath, binPath);
        const npmCallsPath = path.join(tempDir, "npm-calls.jsonl");
        const fakeNpm = [
          `#!${process.execPath}`,
          'import fs from "node:fs";',
          "const args = process.argv.slice(2);",
          `fs.appendFileSync(${JSON.stringify(npmCallsPath)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");`,
          'if (args[0] === "view") process.stdout.write(JSON.stringify("0.119.0"));',
          "process.exit(0);",
        ].join("\n");
        yield* fs.writeFileString(npmPath, fakeNpm);
        yield* fs.chmod(npmPath, 0o755);
        yield* fs.writeFileString(
          wrapperPath,
          `#!/usr/bin/env bash\nexec node "${cliPath}" "$@"\n`,
        );
        yield* fs.chmod(wrapperPath, 0o755);

        for (const [target, manifestName] of [
          [projectCli, "zcode-acp-server"],
          [pnpmCli, "zcode-acp-server"],
        ] as const) {
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.writeFileString(target, "#!/usr/bin/env node\n");
          yield* fs.writeFileString(
            path.join(path.dirname(path.dirname(target)), "package.json"),
            JSON.stringify({ name: manifestName, version: "0.95.1" }),
          );
        }

        const makeContext = (
          overrides: Partial<ProviderMaintenanceResolutionContext>,
        ): ProviderMaintenanceResolutionContext => ({
          binaryPath: "zcode-acp-server",
          resolvedCommandPath: binPath,
          realCommandPath: cliPath,
          env: { PATH: binDir },
          platform: "linux",
          ...overrides,
        });

        const symlinkCaps = yield* ZcodeMaintenanceResolver.resolve(makeContext({}));
        assert.isNotNull(symlinkCaps.update);
        assert.equal(symlinkCaps.update?.executable, "npm");
        const args = symlinkCaps.update?.args ?? [];
        assert.deepEqual(
          args,
          [
            "install",
            "--global=false",
            "--prefix",
            prefix,
            "--allow-scripts=zcode-acp-server",
            "zcode-acp-server@latest",
          ],
          "update must target the local prefix in non-global mode so dist/cli.js is replaced in place",
        );
        assert.notInclude(args, "-g");
        assert.notInclude(args, "--global");
        assert.include(args, "zcode-acp-server@latest");

        const advisory = createProviderVersionAdvisory({
          driver: ZcodeDriver.driverKind,
          currentVersion: "0.95.1",
          latestVersion: "0.119.0",
          maintenanceCapabilities: symlinkCaps,
        });
        assert.equal(advisory.status, "behind_latest");
        assert.isTrue(advisory.canUpdate);
        assert.isTrue(advisory.canInstallVersion);
        assert.notInclude(advisory.message ?? "", "update it with the app");
        assert.deepEqual(makeTargetedProviderUpdateAction(symlinkCaps, "0.119.0")?.args, [
          "install",
          "--global=false",
          "--prefix",
          prefix,
          "--allow-scripts=zcode-acp-server",
          "zcode-acp-server@0.119.0",
        ]);

        assert.isDefined(symlinkCaps.lookupLatestVersion);
        const lookedUp = yield* symlinkCaps.lookupLatestVersion!;
        assert.equal(lookedUp, "0.119.0");
        const npmCalls = (yield* fs.readFileString(npmCallsPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { cwd: string; args: string[] });
        assert.isAbove(npmCalls.length, 0);
        const viewCall = npmCalls[0]!;
        assert.notInclude(viewCall.args, "--global");
        assert.notInclude(viewCall.args, "-g");
        assert.include(viewCall.args, "--global=false");
        assert.equal(yield* fs.realPath(viewCall.cwd), yield* fs.realPath(prefix));

        const wrapperCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            binaryPath: wrapperPath,
            resolvedCommandPath: wrapperPath,
            realCommandPath: wrapperPath,
          }),
        );
        assert.isNull(wrapperCaps.update);

        const explicitProjectCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            binaryPath: projectCli,
            resolvedCommandPath: projectCli,
            realCommandPath: projectCli,
          }),
        );
        assert.isNull(explicitProjectCaps.update);

        const relativeBinaryCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            binaryPath: "./node_modules/zcode-acp-server/dist/cli.js",
          }),
        );
        assert.isNull(relativeBinaryCaps.update);

        const projectCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            resolvedCommandPath: projectCli,
            realCommandPath: projectCli,
          }),
        );
        assert.isNull(projectCaps.update);

        const pnpmCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            resolvedCommandPath: pnpmCli,
            realCommandPath: pnpmCli,
          }),
        );
        assert.isNull(pnpmCaps.update);

        const noNpmCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({ env: { PATH: emptyBinDir } }),
        );
        assert.isNull(noNpmCaps.update);

        const crossInstallShim = path.join(pkgDir, "..", ".bin", "zcode-acp-server");
        yield* fs.makeDirectory(path.dirname(crossInstallShim), { recursive: true });
        yield* fs.symlink(projectCli, crossInstallShim);
        const crossLinkCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({
            binaryPath: crossInstallShim,
            resolvedCommandPath: crossInstallShim,
            realCommandPath: projectCli,
          }),
        );
        assert.isNull(crossLinkCaps.update);

        for (const collidingName of ["zcode-acp-server", "zcode-acp-demo"]) {
          const collisionPrefix = path.join(tempDir, collidingName);
          const collisionPkg = path.join(collisionPrefix, "node_modules", "zcode-acp-server");
          yield* fs.makeDirectory(path.join(collisionPkg, "dist"), { recursive: true });
          yield* fs.writeFileString(
            path.join(collisionPkg, "package.json"),
            JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
          );
          yield* fs.writeFileString(
            path.join(collisionPkg, "dist", "cli.js"),
            "#!/usr/bin/env node\n",
          );
          const collisionCaps = yield* ZcodeMaintenanceResolver.resolve(
            makeContext({
              resolvedCommandPath: path.join(collisionPkg, "dist", "cli.js"),
              realCommandPath: path.join(collisionPkg, "dist", "cli.js"),
            }),
          );
          assert.isNull(
            collisionCaps.update,
            `${collidingName} must not be treated as a dedicated prefix`,
          );
        }

        const businessPrefix = path.join(tempDir, "zcode-acp-9.9.9");
        const businessPkg = path.join(businessPrefix, "node_modules", "zcode-acp-server");
        yield* fs.makeDirectory(path.join(businessPkg, "dist"), { recursive: true });
        yield* fs.writeFileString(
          path.join(businessPkg, "package.json"),
          JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
        );
        const businessCli = path.join(businessPkg, "dist", "cli.js");
        yield* fs.writeFileString(businessCli, "#!/usr/bin/env node\n");
        yield* fs.writeFileString(
          path.join(businessPrefix, "package.json"),
          JSON.stringify({ dependencies: { "zcode-acp-server": "^0.95.1", lodash: "^4.17.0" } }),
        );
        const businessCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({ resolvedCommandPath: businessCli, realCommandPath: businessCli }),
        );
        assert.isNull(businessCaps.update);

        yield* fs.writeFileString(
          path.join(prefix, "package.json"),
          JSON.stringify({ dependencies: { "zcode-acp-server": "0.95.1" } }),
        );
        const pureManifestCaps = yield* ZcodeMaintenanceResolver.resolve(makeContext({}));
        assert.isNotNull(pureManifestCaps.update);

        const winRelativeCaps = yield* ZcodeMaintenanceResolver.resolve(
          makeContext({ platform: "win32", binaryPath: "a/foo" }),
        );
        assert.isNull(winRelativeCaps.update);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves one-click maintenance for non-executable explicit .js bridge paths only in dedicated prefixes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-0644-js-" });
        const dedicatedPrefix = path.join(tempDir, "share", "zcode-acp-0.95.1");
        const dedicatedCli = path.join(
          dedicatedPrefix,
          "node_modules",
          "zcode-acp-server",
          "dist",
          "cli.js",
        );
        const projectPrefix = path.join(tempDir, "client-project");
        const projectCli = path.join(
          projectPrefix,
          "node_modules",
          "zcode-acp-server",
          "dist",
          "cli.js",
        );
        const binDir = path.join(tempDir, "bin");

        for (const cli of [dedicatedCli, projectCli]) {
          yield* fs.makeDirectory(path.dirname(cli), { recursive: true });
          yield* fs.writeFileString(
            path.join(path.dirname(path.dirname(cli)), "package.json"),
            JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
          );
          yield* fs.writeFileString(cli, "#!/usr/bin/env node\n");
          yield* fs.chmod(cli, 0o644);
        }
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.writeFileString(path.join(binDir, "npm"), "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(path.join(binDir, "npm"), 0o755);

        const dedicatedCaps = yield* resolveZcodeMaintenanceCapabilitiesEffect({
          binaryPath: dedicatedCli,
          env: { PATH: binDir },
        });
        assert.isNotNull(dedicatedCaps.update);
        assert.deepEqual(dedicatedCaps.update?.args, [
          "install",
          "--global=false",
          "--prefix",
          yield* fs.realPath(dedicatedPrefix),
          "--allow-scripts=zcode-acp-server",
          "zcode-acp-server@latest",
        ]);
        assert.notInclude(dedicatedCaps.update?.args ?? [], "-g");

        const projectCaps = yield* resolveZcodeMaintenanceCapabilitiesEffect({
          binaryPath: projectCli,
          env: { PATH: binDir },
        });
        assert.isNull(projectCaps.update);

        yield* fs.chmod(dedicatedCli, 0o755);
        yield* fs.symlink(dedicatedCli, path.join(binDir, "cli.js"));
        const bareScriptCaps = yield* resolveZcodeMaintenanceCapabilitiesEffect({
          binaryPath: "cli.js",
          env: { PATH: binDir },
        });
        assert.isNull(bareScriptCaps.update);
        assert.isUndefined(bareScriptCaps.managedUpdate);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs the resolved local-prefix update command against the bridge PATH actually spawns and upgrades it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-prefix-e2e-" });
        const prefix = path.join(tempDir, ".local", "share", "zcode-acp-0.95.1");
        const pkgDir = path.join(prefix, "node_modules", "zcode-acp-server");
        const cliPath = path.join(pkgDir, "dist", "cli.js");
        const binDir = path.join(tempDir, "bin");
        const binPath = path.join(binDir, "zcode-acp-server");
        const fakeNpmPath = path.join(binDir, "npm");

        yield* fs.makeDirectory(path.dirname(cliPath), { recursive: true });
        yield* fs.makeDirectory(binDir, { recursive: true });

        const peerCli = (version: string) =>
          [
            `#!${process.execPath}`,
            'import { createInterface } from "node:readline";',
            "for await (const line of createInterface({ input: process.stdin })) {",
            "  const { id, method } = JSON.parse(line);",
            "  if (id === undefined) continue;",
            '  if (method === "initialize") {',
            `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "zcode-acp-server", version: ${JSON.stringify(version)} } } }) + "\\n");`,
            '  } else if (method === "session/new") {',
            '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "zcode-prefix-sess" } }) + "\\n");',
            "  } else {",
            '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\\n");',
            "  }",
            "}",
          ].join("\n");

        const fakeNpm = [
          `#!${process.execPath}`,
          'import fs from "node:fs";',
          'import path from "node:path";',
          "const args = process.argv.slice(2);",
          'if (args[0] === "view") { process.stdout.write(JSON.stringify("0.119.0")); process.exit(0); }',
          'const prefixIndex = args.indexOf("--prefix");',
          "const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : null;",
          'if (args[0] === "install" && prefix) {',
          '  const forceLocal = args.includes("--global=false");',
          '  const globalRequested = args.includes("-g") || args.includes("--global") || process.env.npm_config_global === "true";',
          '  const root = !forceLocal && globalRequested ? path.join(prefix, "lib", "node_modules") : path.join(prefix, "node_modules");',
          '  const targetPkg = path.join(root, "zcode-acp-server");',
          '  fs.mkdirSync(path.join(targetPkg, "dist"), { recursive: true });',
          '  fs.writeFileSync(path.join(targetPkg, "package.json"), JSON.stringify({ name: "zcode-acp-server", version: "0.119.0" }));',
          `  fs.writeFileSync(path.join(targetPkg, "dist", "cli.js"), ${JSON.stringify(peerCli("0.119.0"))}, { mode: 0o755 });`,
          "}",
          "process.exit(0);",
        ].join("\n");

        yield* fs.writeFileString(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
        );
        yield* fs.writeFileString(cliPath, peerCli("0.95.1"));
        yield* fs.chmod(cliPath, 0o755);
        yield* fs.symlink(cliPath, binPath);
        yield* fs.writeFileString(fakeNpmPath, fakeNpm);
        yield* fs.chmod(fakeNpmPath, 0o755);

        const instance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode-local-prefix-e2e"),
          displayName: undefined,
          enabled: true,
          environment: [],
          config: decodeSettings({}),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: binDir, HOME: tempDir }),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );

        const before = yield* instance.snapshot.refresh;
        assert.equal(before.version, "0.95.1");
        assert.equal(before.versionAdvisory?.status, "behind_latest");
        assert.isTrue(before.versionAdvisory?.canUpdate);

        const maintenance = yield* instance.snapshot.resolveMaintenance();
        const update = maintenance.update;
        assert.isNotNull(update);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exitCode = yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(update!.executable, update!.args, {
                env: { ...(update?.env ?? { PATH: binDir }), npm_config_global: "true" },
                extendEnv: true,
                stdin: "ignore",
              }),
            );
            yield* Effect.forkScoped(Stream.runDrain(child.stdout));
            yield* Effect.forkScoped(Stream.runDrain(child.stderr));
            return yield* child.exitCode;
          }),
        );
        assert.equal(Number(exitCode), 0);

        const after = yield* instance.snapshot.refresh;
        assert.equal(after.version, "0.119.0");
        assert.equal(after.versionAdvisory?.status, "current");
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

  const limitNoticesFor = (status: ServerProviderDraft): readonly string[] =>
    collectLimitNotices(
      new Map([
        [
          EnvironmentId.make("env-zcode"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                {
                  ...status,
                  instanceId: ProviderInstanceId.make("zcode-quota"),
                  driver: ProviderDriverKind.make("zcode"),
                },
              ],
            },
          },
        ],
      ]),
    );
  // Quota overlaps session startup, so the bridge may receive the two requests in either order.
  const statusProbeRequests = (requests: ReadonlyArray<string>) => [...requests].sort();

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads GLM Coding Plan 5h and Week windows from quota/status without blocking a ready status",
    () =>
      Effect.gen(function* () {
        const peer = yield* makeQuotaPeer();
        const atHome = Effect.provideService(HostProcess.HomeDirectory, peer.tempDir);
        yield* peer.answer({ response: glmQuota(62.5, 18) });
        const status = yield* checkZcodeProviderStatus(peer.settings, {}).pipe(atHome);
        assert.equal(status.status, "ready");
        assert.equal(status.auth.status, "unknown");
        assert.deepStrictEqual(
          status.models.map((model) => model.slug),
          ["default"],
        );
        assert.deepStrictEqual(quotaWindowReadings(status.usageLimits), [
          ["token_5h", 62.5],
          ["token_week", 18],
        ]);
        assert.deepStrictEqual(
          status.usageLimits?.windows.map((window) => window.label),
          ["5h", "Week"],
        );
        assert.deepStrictEqual(limitNoticesFor(status), []);
        assert.deepStrictEqual(statusProbeRequests(yield* peer.requests), [
          "initialize",
          "quota/status",
          "session/new",
        ]);

        const probed = (yield* peer.requests).length;
        yield* peer.answer({ response: glmQuota(70, 20) });
        const usageLimits = yield* probeZcodeUsageLimits(peer.settings, {}).pipe(atHome);
        assert.deepStrictEqual(quotaWindowReadings(usageLimits), [
          ["token_5h", 70],
          ["token_week", 20],
        ]);
        assert.deepStrictEqual((yield* peer.requests).slice(probed), [
          "initialize",
          "quota/status",
        ]);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reports a bridge without quota/status as having no plan limits",
    () =>
      Effect.gen(function* () {
        const peer = yield* makeQuotaPeer();
        const atHome = Effect.provideService(HostProcess.HomeDirectory, peer.tempDir);
        yield* peer.answer({ kind: "unsupported" });
        const status = yield* checkZcodeProviderStatus(peer.settings, {}).pipe(atHome);
        assert.equal(status.status, "ready");
        assert.deepStrictEqual(
          status.models.map((model) => model.slug),
          ["default"],
        );
        assert.deepStrictEqual(status.usageLimits?.windows, []);
        assert.deepStrictEqual(status.usageLimits?.unavailable, { reason: "unsupported" });
        assert.deepStrictEqual(limitNoticesFor(status), []);

        const probed = (yield* peer.requests).length;
        const usageLimits = yield* probeZcodeUsageLimits(peer.settings, {}).pipe(atHome);
        assert.deepStrictEqual(usageLimits?.unavailable, { reason: "unsupported" });
        assert.deepStrictEqual((yield* peer.requests).slice(probed), [
          "initialize",
          "quota/status",
        ]);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps the status ready when quota/status fails or is unreadable",
    () =>
      Effect.gen(function* () {
        const peer = yield* makeQuotaPeer();
        const atHome = Effect.provideService(HostProcess.HomeDirectory, peer.tempDir);
        const failedReads = [
          { label: "an error reply", script: { kind: "error" } },
          { label: "an unreadable payload", script: { response: { pools: "none" } } },
        ] satisfies ReadonlyArray<{ readonly label: string; readonly script: QuotaPeerScript }>;
        for (const { label, script } of failedReads) {
          yield* peer.answer(script);
          const status = yield* checkZcodeProviderStatus(peer.settings, {}).pipe(atHome);
          assert.equal(status.status, "ready", label);
          assert.deepStrictEqual(
            status.models.map((model) => model.slug),
            ["default"],
            label,
          );
          assert.equal(status.usageLimits?.unavailable?.reason, "probeFailed", label);
          assert.deepStrictEqual(
            limitNoticesFor(status),
            [`ZCode: ${status.usageLimits?.unavailable?.message}`],
            label,
          );

          const probed = (yield* peer.requests).length;
          const usageLimits = yield* probeZcodeUsageLimits(peer.settings, {}).pipe(atHome);
          assert.equal(usageLimits?.unavailable?.reason, "probeFailed", label);
          assert.deepStrictEqual(
            (yield* peer.requests).slice(probed),
            ["initialize", "quota/status"],
            label,
          );
        }
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "still reports usage limits when session/new fails",
    () =>
      Effect.gen(function* () {
        const peer = yield* makeQuotaPeer();
        const atHome = Effect.provideService(HostProcess.HomeDirectory, peer.tempDir);
        yield* peer.answer({ response: glmQuota(62.5, 18), session: "error" });
        const status = yield* checkZcodeProviderStatus(peer.settings, {}).pipe(atHome);
        assert.equal(status.status, "ready");
        assert.deepStrictEqual(
          status.models.map((model) => model.slug),
          ["default"],
        );
        assert.deepStrictEqual(quotaWindowReadings(status.usageLimits), [
          ["token_5h", 62.5],
          ["token_week", 18],
        ]);
        assert.deepStrictEqual(statusProbeRequests(yield* peer.requests), [
          "initialize",
          "quota/status",
          "session/new",
        ]);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refreshes usage over quota/status alone, clears windows once no plan is reported, and keeps them across a failed read",
    () =>
      Effect.gen(function* () {
        const peer = yield* makeQuotaPeer();
        yield* peer.answer({ response: glmQuota(62.5, 18) });
        const instance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode-quota"),
          displayName: undefined,
          enabled: true,
          environment: [],
          config: peer.settings,
        }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.HomeDirectory, peer.tempDir),
        );
        const initial = yield* instance.snapshot.refresh;
        assert.equal(initial.status, "ready");
        assert.deepStrictEqual(quotaWindowReadings(initial.usageLimits), [
          ["token_5h", 62.5],
          ["token_week", 18],
        ]);
        const usageLimitsAfterRefresh = () =>
          instance.snapshot.refreshUsage!().pipe(
            Effect.andThen(instance.snapshot.getSnapshot),
            Effect.map((snapshot) => snapshot.usageLimits),
          );

        yield* peer.answer({ response: glmQuota(70, 20) });
        assert.deepStrictEqual(quotaWindowReadings(yield* usageLimitsAfterRefresh()), [
          ["token_5h", 70],
          ["token_week", 20],
        ]);

        const exhausted: Array<readonly [string, number]> = [
          ["token_5h", 100],
          ["token_week", 100],
        ];
        const noPlan = [
          {
            label: "no active plan",
            script: {
              response: quotaStatusWithGlm({
                poolId: "glm",
                state: "unavailable",
                description: "no active plan",
                meters: [],
              }),
            },
          },
          { label: "no pools", script: { response: { pools: [] } } },
          {
            label: "only MCP meters",
            script: {
              response: quotaStatusWithGlm({
                poolId: "glm",
                meters: [{ meterId: "mcp", label: "MCP", usedPercent: 40 }],
              }),
            },
          },
          { label: "a bridge without quota/status", script: { kind: "unsupported" } },
        ] satisfies ReadonlyArray<{ readonly label: string; readonly script: QuotaPeerScript }>;
        for (const { label, script } of noPlan) {
          yield* peer.answer({ response: glmQuota(100, 100) });
          assert.deepStrictEqual(
            quotaWindowReadings(yield* usageLimitsAfterRefresh()),
            exhausted,
            `${label}: exhausted windows return first`,
          );
          const probed = (yield* peer.requests).length;
          yield* peer.answer(script);
          const cleared = yield* usageLimitsAfterRefresh();
          assert.deepStrictEqual(cleared?.windows, [], label);
          assert.deepStrictEqual(cleared?.unavailable, { reason: "unsupported" }, label);
          assert.deepStrictEqual(
            (yield* peer.requests).slice(probed),
            ["initialize", "quota/status"],
            label,
          );
        }

        yield* peer.answer({ response: glmQuota(100, 100) });
        yield* usageLimitsAfterRefresh();
        yield* peer.answer({ kind: "error" });
        const retained = yield* usageLimitsAfterRefresh();
        assert.deepStrictEqual(quotaWindowReadings(retained), exhausted);
        assert.isUndefined(retained?.unavailable);
      }),
  );
});

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "force-kills an unresponsive npm view child when the lookup is interrupted",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zcode-kill-npm-" });
      const prefix = path.join(tempDir, "zcode-acp-0.95.1");
      const pkgDir = path.join(prefix, "node_modules", "zcode-acp-server");
      const cliPath = path.join(pkgDir, "dist", "cli.js");
      const binDir = path.join(tempDir, "bin");
      const pidFile = path.join(tempDir, "npm.pid");

      yield* fs.makeDirectory(path.dirname(cliPath), { recursive: true });
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "zcode-acp-server", version: "0.95.1" }),
      );
      yield* fs.writeFileString(cliPath, "#!/usr/bin/env node\n");
      yield* fs.chmod(cliPath, 0o755);
      yield* fs.writeFileString(
        path.join(binDir, "npm"),
        [
          `#!${process.execPath}`,
          'import fs from "node:fs";',
          'process.on("SIGTERM", () => {});',
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      yield* fs.chmod(path.join(binDir, "npm"), 0o755);

      const caps = yield* ZcodeMaintenanceResolver.resolve({
        binaryPath: "zcode-acp-server",
        resolvedCommandPath: cliPath,
        realCommandPath: cliPath,
        env: { PATH: binDir },
        platform: "linux",
      });
      assert.isDefined(caps.lookupLatestVersion);

      const result = yield* caps.lookupLatestVersion!.pipe(
        Effect.timeoutOption(Duration.millis(500)),
      );
      assert.isTrue(Option.isNone(result));

      const pid = Number(yield* fs.readFileString(pidFile));
      const isAlive = yield* Effect.sync(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      });
      assert.isFalse(isAlive, "timed-out npm child process must be terminated");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
