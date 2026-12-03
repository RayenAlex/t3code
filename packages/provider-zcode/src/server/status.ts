import type * as EffectAcpSchema from "effect-acp/compat";
import {
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { ZcodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";
import {
  buildServerProvider,
  isCommandMissingCause,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  configuredZcodeBridgePath,
  isZcodeNodeScriptPath,
  makeZcodeAcpRuntime,
  resolveZcodePaths,
  ZCODE_DEFAULT_MODEL_SLUG,
  ZCODE_DRIVER_KIND,
  ZCODE_MODE_CONFIG_ID,
  ZCODE_MODEL_CONFIG_ID,
  ZCODE_SUPPORTED_RUNTIME_MODES,
  type ZcodeResolvedPaths,
} from "./acpSupport.ts";

const ZCODE_PRESENTATION = {
  displayName: "ZCode",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ZCODE_SUPPORTED_RUNTIME_MODES,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const ZCODE_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: ZCODE_DEFAULT_MODEL_SLUG,
    name: "ZCode default",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];
const ZCODE_PROBE_TIMEOUT_MS = 10_000;
const INCOMPATIBLE_ACP_V2_BRIDGE_VERSION = "0.98.0";

export function isIncompatibleZcodeBridgeVersion(input: {
  readonly agentName?: string | null | undefined;
  readonly version?: string | null | undefined;
  readonly protocolVersion?: number | null | undefined;
}): boolean {
  return (
    input.agentName === "zcode-acp-server" &&
    input.version === INCOMPATIBLE_ACP_V2_BRIDGE_VERSION &&
    (input.protocolVersion ?? 1) >= 2
  );
}

/**
 * Extracts ZCode models and non-mode session option descriptors (such as `thought`)
 * from an ACP `session/new` response. `mode` is excluded because T3 locks it to runtimeMode.
 */
export function zcodeModelsFromConfigOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ReadonlyArray<ServerProviderModel> | undefined {
  if (!configOptions || configOptions.length === 0) return undefined;
  const modelOption = configOptions.find(
    (option) =>
      option.type === "select" &&
      (option.id === ZCODE_MODEL_CONFIG_ID || option.category === "model"),
  );
  if (modelOption?.type !== "select") return undefined;

  const optionDescriptors: ReadonlyArray<ProviderOptionDescriptor> = acpProviderOptionDescriptors({
    configOptions: configOptions.filter(
      (option) => option.id !== ZCODE_MODE_CONFIG_ID && option.category !== "mode",
    ),
    modeState: undefined,
  });
  const capabilities =
    optionDescriptors.length > 0
      ? createModelCapabilities({ optionDescriptors })
      : EMPTY_CAPABILITIES;

  const choices = flattenSelectChoices(modelOption.options);
  if (choices.length === 0) return undefined;

  const currentModelId = modelOption.currentValue.trim();
  const seen = new Set<string>();
  const models: Array<ServerProviderModel> = [];
  for (const choice of choices) {
    const slug = choice.value.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    models.push({
      slug,
      name: choice.name.trim() || slug,
      isCustom: false,
      ...(slug === currentModelId ? { isDefault: true } : {}),
      capabilities,
    });
  }
  return models.length > 0 ? models : undefined;
}

const zcodeModels = (
  settings: ZcodeSettings,
  listed: ReadonlyArray<ServerProviderModel> = ZCODE_BUILT_IN_MODELS,
) => providerModelsFromSettings(listed, settings.customModels, EMPTY_CAPABILITIES);

const snapshot = (
  settings: ZcodeSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
) => ({
  ...buildServerProvider({
    driver: ZCODE_DRIVER_KIND,
    presentation: ZCODE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: zcodeModels(settings, listed),
    probe,
  }),
  supportsTextGeneration: false,
});

export const buildInitialZcodeProviderSnapshot = Effect.fn(
  "ZcodeProvider.buildInitialZcodeProviderSnapshot",
)(function* (settings: ZcodeSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking ZCode ACP bridge availability..."
      : "ZCode is disabled in T3 Code settings.",
  });
});

interface ZcodeBridgeProbe {
  readonly agentName: string | null;
  readonly version: string | null;
  readonly protocolVersion: number | null;
  readonly models: ReadonlyArray<ServerProviderModel> | undefined;
  readonly sessionTimedOut: boolean;
}

const probeZcodeBridge = Effect.fn("ZcodeProvider.probeZcodeBridge")(function* (
  resolved: ZcodeResolvedPaths,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const cwd = yield* HostProcess.WorkingDirectory;
  const runtime = yield* makeZcodeAcpRuntime({
    resolved,
    environment,
    cwd,
    clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
  });
  const initResult = yield* runtime.initialize().pipe(Effect.timeoutOption(timeoutMs));
  if (Option.isNone(initResult)) {
    return {
      agentName: null,
      version: null,
      protocolVersion: null,
      models: undefined,
      sessionTimedOut: true,
    } satisfies ZcodeBridgeProbe;
  }
  const agentName = initResult.value.agentInfo?.name ?? null;
  const version = initResult.value.agentInfo?.version ?? null;
  const protocolVersion = initResult.value.protocolVersion ?? null;
  if (isIncompatibleZcodeBridgeVersion({ agentName, version, protocolVersion })) {
    return {
      agentName,
      version,
      protocolVersion,
      models: undefined,
      sessionTimedOut: false,
    } satisfies ZcodeBridgeProbe;
  }

  // zcode-acp-server@0.95.1 uses lazy session creation (no backend spawn, no MCP launch),
  // but macOS Keychain ACL prompts can block `session/new`, so guard it with a strict timeout.
  const sessionResult = yield* runtime.start().pipe(Effect.timeoutOption(timeoutMs), Effect.result);
  if (Result.isFailure(sessionResult)) {
    return {
      agentName,
      version,
      protocolVersion,
      models: undefined,
      sessionTimedOut: false,
    } satisfies ZcodeBridgeProbe;
  }
  if (Option.isNone(sessionResult.success)) {
    return {
      agentName,
      version,
      protocolVersion,
      models: undefined,
      sessionTimedOut: true,
    } satisfies ZcodeBridgeProbe;
  }
  const configOptions = yield* runtime.getConfigOptions;
  return {
    agentName,
    version,
    protocolVersion,
    models: zcodeModelsFromConfigOptions(configOptions),
    sessionTimedOut: false,
  } satisfies ZcodeBridgeProbe;
}, Effect.scoped);

export const checkZcodeProviderStatus = Effect.fn("checkZcodeProviderStatus")(function* (
  settings: ZcodeSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "ZCode is disabled in T3 Code settings.",
    });
  }

  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const probeEnvironment = providerProbeEnvironment(environment);
  const configuredBridge = configuredZcodeBridgePath(settings, probeEnvironment);
  let nodeExecutable: string | undefined;
  if (isZcodeNodeScriptPath(configuredBridge)) {
    const resolvedNode = yield* resolveNodeExecutable("ZCode", probeEnvironment).pipe(
      Effect.result,
    );
    if (Result.isFailure(resolvedNode)) {
      return snapshot(settings, checkedAt, {
        installed: false,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedNode.failure.message,
      });
    }
    nodeExecutable = resolvedNode.success;
  }
  const resolved = yield* resolveZcodePaths({
    settings,
    environment: probeEnvironment,
    homeDirectory,
    platform,
    nodeExecutable,
  });
  const timeoutMs = resolveProviderProbeTimeoutMs("zcode", ZCODE_PROBE_TIMEOUT_MS, environment);
  const probeResult = yield* probeZcodeBridge(resolved, probeEnvironment, timeoutMs).pipe(
    Effect.result,
  );

  if (Result.isFailure(probeResult)) {
    const missing = isCommandMissingCause(probeResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "ZCode ACP bridge (`zcode-acp-server`) is not installed or not on PATH. Install `zcode-acp-server@0.95.1` or set ACP bridge path in settings."
        : "Failed to start the ZCode ACP bridge.",
    });
  }

  const probe = probeResult.success;
  if (isIncompatibleZcodeBridgeVersion(probe)) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version: probe.version,
      status: "warning",
      auth: { status: "unknown" },
      message:
        "zcode-acp-server 0.98.0 has a known ACP v2 MCP compatibility issue. Use 0.95.1 or a patched bridge.",
    });
  }

  if (probe.sessionTimedOut) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version: probe.version,
      status: "warning",
      auth: { status: "unknown" },
      message:
        "ZCode ACP probe timed out while reading credentials. Check OS keyring authorization or configure ZCODE_CREDENTIAL_SECRET.",
    });
  }

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version: probe.version,
      status: "ready",
      auth: { status: "unknown" },
    },
    probe.models,
  );
});
