import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ZcodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import {
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const ZCODE_DRIVER_KIND = ProviderDriverKind.make("zcode");
export const ZCODE_DEFAULT_MODEL_SLUG = "default";
export const ZCODE_MODE_CONFIG_ID = "mode";
export const ZCODE_MODEL_CONFIG_ID = "model";

export const ZCODE_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export function zcodeModeValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): "yolo" | "build" {
  return policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
    ? "yolo"
    : "build";
}

export function zcodeApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once")
      ? [{ decision: "accept", label: "Allow once" } as const]
      : has("allow_always")
        ? [{ decision: "acceptForSession", label: "Always allow" } as const]
        : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

export function zcodePermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition === "allow" && !offersOnce ? "ask" : disposition;
}

const CurrentServerRelease = Schema.fromJsonString(
  Schema.Struct({
    releaseDir: Schema.optional(Schema.String),
  }),
);
const decodeCurrentServerRelease = Schema.decodeUnknownOption(CurrentServerRelease);

const BuiltinTableRevision = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  }),
);
const decodeBuiltinTableRevision = Schema.decodeUnknownOption(BuiltinTableRevision);

const parseRevisionNumber = (raw: string): number => {
  const rev = Option.getOrUndefined(decodeBuiltinTableRevision(raw))?.revision;
  if (typeof rev === "number" && Number.isFinite(rev)) return rev;
  if (typeof rev === "string") {
    const parsed = Number(rev);
    if (Number.isFinite(parsed)) return parsed;
  }
  return -1;
};

const collectBuiltinTableFiles = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
  maxDepth: number,
): Effect.fn.Return<ReadonlyArray<string>> {
  const out: Array<string> = [];
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = yield* fs.readDirectory(current.dir).pipe(Effect.orElseSucceed(() => []));
    for (const name of entries) {
      const full = path.join(current.dir, name);
      if (name === "zcode-builtin.json") {
        out.push(full);
        continue;
      }
      if (current.depth < maxDepth) {
        const info = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => undefined));
        if (info?.type === "Directory") {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      }
    }
  }
  return out;
});

const pickNewestBuiltinTable = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  candidates: ReadonlyArray<string>,
) {
  let bestPath: string | undefined;
  let bestRevision = -2;
  for (const candidate of new Set(candidates)) {
    const raw = yield* fs.readFileString(candidate).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) continue;
    const revision = parseRevisionNumber(raw);
    if (bestPath === undefined || revision > bestRevision) {
      bestPath = candidate;
      bestRevision = revision;
    }
  }
  return bestPath;
});

const ZCODE_BRIDGE_PATH_ENV = "T3CODE_ZCODE_BRIDGE_PATH";

export const isZcodeNodeScriptPath = (target: string): boolean => /\.(?:c|m)?js$/i.test(target);

export const configuredZcodeBridgePath = (
  settings: Pick<ZcodeSettings, "bridgePath"> | null | undefined,
  environment: NodeJS.ProcessEnv,
): string => settings?.bridgePath?.trim() || environment[ZCODE_BRIDGE_PATH_ENV]?.trim() || "";

export interface ZcodeResolvedPaths {
  readonly bridgeCommand: string;
  readonly bridgeArgs: ReadonlyArray<string>;
  readonly cliBinaryPath: string | undefined;
  readonly builtinProviderConfigFile: string | undefined;
  readonly personalProviderConfigFile: string | undefined;
}

export interface ZcodeResolvePathsInput {
  readonly settings: Pick<ZcodeSettings, "bridgePath" | "binaryPath"> | null | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly nodeExecutable?: string | undefined;
}

const fileExists = (fs: FileSystem.FileSystem, target: string) =>
  fs.exists(target).pipe(Effect.orElseSucceed(() => false));

const firstExisting = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  candidates: ReadonlyArray<string>,
) {
  for (const candidate of candidates) {
    if (yield* fileExists(fs, candidate)) return candidate;
  }
  return undefined;
});

const resolveZcodeServerCliPath = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDirectory: string,
) {
  const currentPath = path.join(homeDirectory, ".zcode", "server", "current.json");
  const raw = yield* fs.readFileString(currentPath).pipe(Effect.orElseSucceed(() => undefined));
  if (raw === undefined) return undefined;
  const releaseDir = Option.getOrUndefined(decodeCurrentServerRelease(raw))?.releaseDir?.trim();
  if (!releaseDir) return undefined;
  const candidate = path.join(releaseDir, "runtime", "zcode.cjs");
  return (yield* fileExists(fs, candidate)) ? candidate : undefined;
});

export const resolveZcodePaths = Effect.fn("ZcodeAcpSupport.resolveZcodePaths")(function* (
  input: ZcodeResolvePathsInput,
): Effect.fn.Return<ZcodeResolvedPaths, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configuredBridge = configuredZcodeBridgePath(input.settings, input.environment);

  let bridgeCommand: string;
  let bridgeArgs: ReadonlyArray<string> = [];
  if (configuredBridge.length > 0) {
    if (isZcodeNodeScriptPath(configuredBridge)) {
      bridgeCommand = input.nodeExecutable ?? "node";
      bridgeArgs = [configuredBridge];
    } else {
      bridgeCommand = configuredBridge;
    }
  } else {
    bridgeCommand = "zcode-acp-server";
  }

  const explicitCli = input.settings?.binaryPath?.trim() || input.environment.ZCODE_BIN?.trim();
  const discoveredCli =
    explicitCli && explicitCli.length > 0
      ? explicitCli
      : ((yield* resolveZcodeServerCliPath(fs, path, input.homeDirectory)) ??
        (yield* firstExisting(
          fs,
          input.platform === "darwin"
            ? ["/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"]
            : input.platform === "win32" && input.environment.LOCALAPPDATA
              ? [
                  path.join(
                    input.environment.LOCALAPPDATA,
                    "Programs",
                    "ZCode",
                    "resources",
                    "glm",
                    "zcode.cjs",
                  ),
                ]
              : [],
        )));

  const explicitBuiltin = input.environment.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim();
  const builtinProviderConfigFile = explicitBuiltin
    ? (yield* fileExists(fs, explicitBuiltin))
      ? explicitBuiltin
      : undefined
    : yield* pickNewestBuiltinTable(fs, [
        ...(yield* collectBuiltinTableFiles(
          fs,
          path,
          path.join(input.homeDirectory, ".zcode", "v2", "runtime", "provider"),
          4,
        )),
        path.join(
          input.homeDirectory,
          ".zcode",
          "v2",
          "runtime",
          "provider",
          "bundled",
          "zcode-builtin.json",
        ),
        ...(discoveredCli
          ? [
              path.join(path.dirname(discoveredCli), "provider", "zcode-builtin.json"),
              path.resolve(
                path.dirname(discoveredCli),
                "..",
                "config",
                "provider",
                "zcode-builtin.json",
              ),
            ]
          : []),
      ]);
  const personalProviderConfigFile =
    builtinProviderConfigFile === undefined
      ? undefined
      : input.environment.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
        path.join(input.homeDirectory, ".zcode", "v2", "provider_config.json");

  return {
    bridgeCommand,
    bridgeArgs,
    cliBinaryPath: discoveredCli,
    builtinProviderConfigFile,
    personalProviderConfigFile,
  };
});

const ZCODE_PROBE_TIMEOUT_MS = 10_000;

export const zcodeProbeTimeoutMs = (environment: NodeJS.ProcessEnv): number =>
  resolveProviderProbeTimeoutMs("zcode", ZCODE_PROBE_TIMEOUT_MS, environment);

export const resolveZcodeProbeTarget = Effect.fn("ZcodeAcpSupport.resolveZcodeProbeTarget")(
  function* (
    settings: Pick<ZcodeSettings, "bridgePath" | "binaryPath">,
    environment: NodeJS.ProcessEnv,
  ) {
    const probeEnvironment = providerProbeEnvironment(environment);
    const configuredBridge = configuredZcodeBridgePath(settings, probeEnvironment);
    const nodeExecutable = isZcodeNodeScriptPath(configuredBridge)
      ? yield* resolveNodeExecutable("ZCode", probeEnvironment)
      : undefined;
    return {
      environment: probeEnvironment,
      resolved: yield* resolveZcodePaths({
        settings,
        environment: probeEnvironment,
        homeDirectory: yield* HostProcess.HomeDirectory,
        platform: yield* HostProcess.Platform,
        nodeExecutable,
      }),
    };
  },
);

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const;

function needsNodeEnvProxy(environment: NodeJS.ProcessEnv | undefined): boolean {
  if (environment === undefined || environment.NODE_USE_ENV_PROXY !== undefined) return false;
  return PROXY_ENV_KEYS.some((key) => (environment[key]?.trim().length ?? 0) > 0);
}

export function buildZcodeAcpSpawnInput(
  resolved: ZcodeResolvedPaths,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  const mergedEnv: NodeJS.ProcessEnv = {
    ...environment,
    ...(needsNodeEnvProxy(environment) ? { NODE_USE_ENV_PROXY: "1" } : {}),
    ...(resolved.cliBinaryPath && !environment?.ZCODE_BIN
      ? { ZCODE_BIN: resolved.cliBinaryPath }
      : {}),
    ...(resolved.builtinProviderConfigFile && !environment?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
      ? { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: resolved.builtinProviderConfigFile }
      : {}),
    ...(resolved.personalProviderConfigFile && !environment?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      ? { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: resolved.personalProviderConfigFile }
      : {}),
  };
  return {
    command: resolved.bridgeCommand,
    args: [...resolved.bridgeArgs],
    cwd,
    env: mergedEnv,
  };
}

export interface ZcodeAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly resolved: ZcodeResolvedPaths;
  readonly environment?: NodeJS.ProcessEnv;
}

const isPluginSeedConflict = Schema.is(
  Schema.Struct({ details: Schema.Literal("zcode create failed: Plugin seed sources changed") }),
);

function retryZcodeRequestAfter(error: EffectAcpErrors.AcpError) {
  if (
    error._tag === "AcpRequestError" &&
    error.code === -32603 &&
    error.operation === "receive-response" &&
    (error.method === "session/prompt" || error.method === "session/set_config_option") &&
    isPluginSeedConflict(error.data)
  ) {
    return "250 millis" as const;
  }
  return undefined;
}

const ZCODE_TODOWRITE_TITLE_PATTERN = /^todowrite(?:\s*:|$)/i;

type AcpPlanEntries = Extract<
  EffectAcpSchema.SessionUpdate,
  { readonly sessionUpdate: "plan" }
>["entries"];

function isZcodeTodoWriteUpdate(
  update: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): boolean {
  const meta = update._meta;
  if (
    Predicate.isObject(meta) &&
    Predicate.isObject(meta.claudeCode) &&
    typeof meta.claudeCode.toolName === "string"
  ) {
    return meta.claudeCode.toolName.trim().toLowerCase() === "todowrite";
  }
  return (
    typeof update.title === "string" &&
    ZCODE_TODOWRITE_TITLE_PATTERN.test(update.title.trim()) &&
    (update.kind === undefined || update.kind === null || update.kind === "other")
  );
}

function parseJsonIfString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function zcodeTodoWriteEntries(payload: unknown): AcpPlanEntries | undefined {
  const parsed = parseJsonIfString(payload);
  if (!Predicate.isObject(parsed) || !Array.isArray(parsed.todos)) return undefined;
  const todos: ReadonlyArray<unknown> = parsed.todos;
  return todos.flatMap((todo) => {
    if (!Predicate.isObject(todo) || typeof todo.content !== "string") return [];
    const status =
      todo.status === "done"
        ? "completed"
        : todo.status === "running"
          ? "in_progress"
          : todo.status === "canceled"
            ? "cancelled"
            : typeof todo.status === "string"
              ? todo.status
              : "pending";
    const priority =
      todo.priority === "high" || todo.priority === "medium" || todo.priority === "low"
        ? todo.priority
        : "medium";
    return [{ content: todo.content, priority, status }];
  });
}

export function makeZcodeTodoWritePlans() {
  const calls = new Set<string>();
  const emittedSignatures = new Map<string, string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification | undefined => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    const key = `${notification.sessionId}\u0000${update.toolCallId}`;
    if (isZcodeTodoWriteUpdate(update)) {
      calls.add(key);
    }
    if (!calls.has(key)) return notification;
    const isTerminal = update.status === "completed" || update.status === "failed";
    if (update.status === "failed") {
      calls.delete(key);
      emittedSignatures.delete(key);
      return undefined;
    }
    const entries =
      zcodeTodoWriteEntries(update.rawInput) ?? zcodeTodoWriteEntries(update.rawOutput);
    const signature = entries === undefined ? undefined : JSON.stringify(entries);
    const shouldEmit =
      entries !== undefined && signature !== undefined && emittedSignatures.get(key) !== signature;
    if (isTerminal) {
      calls.delete(key);
      emittedSignatures.delete(key);
    } else if (shouldEmit) {
      emittedSignatures.set(key, signature);
    }
    return shouldEmit ? { ...notification, update: { sessionUpdate: "plan", entries } } : undefined;
  };
}

const ZCODE_MCP_TOOL_ERROR_PREFIX = "mcp tool returned an error:";

const isZcodeMcpToolErrorText = (value: unknown): boolean =>
  typeof value === "string" &&
  value.trimStart().toLowerCase().startsWith(ZCODE_MCP_TOOL_ERROR_PREFIX);

function hasZcodeMcpToolErrorText(value: unknown, depth = 3): boolean {
  if (isZcodeMcpToolErrorText(value)) return true;
  if (depth === 0) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasZcodeMcpToolErrorText(item, depth - 1));
  }
  if (!Predicate.isObject(value)) return false;
  return (
    hasZcodeMcpToolErrorText(value.text, depth - 1) ||
    hasZcodeMcpToolErrorText(value.content, depth - 1)
  );
}

function isZcodeMcpToolErrorOutput(rawOutput: unknown): boolean {
  const output = parseJsonIfString(rawOutput) ?? rawOutput;
  return (
    (Predicate.isObject(output) && (output.isError === true || output.is_error === true)) ||
    hasZcodeMcpToolErrorText(output)
  );
}

export function normalizeZcodeMcpToolError(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const { update } = notification;
  if (
    (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") ||
    update.status !== "completed"
  ) {
    return notification;
  }
  const isError =
    isZcodeMcpToolErrorOutput(update.rawOutput) ||
    (update.content ?? []).some((block) => hasZcodeMcpToolErrorText(block));
  return isError
    ? { ...notification, update: { ...update, status: "failed" as const } }
    : notification;
}

export const makeZcodeAcpRuntime = Effect.fn("ZcodeAcpSupport.makeZcodeAcpRuntime")(function* (
  input: ZcodeAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const { resolved, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildZcodeAcpSpawnInput(resolved, input.cwd, environment),
      retryRequestAfter: retryZcodeRequestAfter,
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
