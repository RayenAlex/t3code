import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  NodeRuntimeUnavailableError,
  resolveNodeExecutable,
  resolveSelfInvocation,
  type SelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import { type ModelSelection, type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { ZcodeSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  configuredZcodeBridgePath,
  isZcodeNodeScriptPath,
  makeZcodeAcpRuntime,
  makeZcodeTodoWritePlans,
  resolveZcodePaths,
  ZCODE_DEFAULT_MODEL_SLUG,
  ZCODE_DRIVER_KIND,
  ZCODE_MODE_CONFIG_ID,
  zcodeApprovalOptions,
  zcodeModeValue,
  zcodePermissionDisposition,
  type ZcodeResolvedPaths,
} from "./acpSupport.ts";

const DEFAULT_ZCODE_SETTINGS = Schema.decodeSync(ZcodeSettings)({});

const ZCODE_TASK_PROGRESS_INSTRUCTIONS = `<task_progress_reporting>
T3 Code's Task Coordination panel shows your live progress from \`TodoWrite\`. Whenever a request involves more than a trivial 1-2 step reply (including multi-file or multi-repo research, analysis, planning, or implementation with 3+ steps), call \`TodoWrite\` before your main work with 3-8 concise steps (first step \`in_progress\`), update step statuses as you advance, and mark all steps \`completed\` before your final reply. Skip only for simple 1-2 step questions or trivial single edits.
</task_progress_reporting>`;

const ZcodeProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);

const USAGE_LIMIT_PATTERN =
  /exceed quota limit|(?:error|code|status)["']?\s*[:=#]?\s*["']?1005\b|rate.?limit|quota.?exceeded|insufficient.?quota/i;

export function zcodePromptFailure(cause: unknown) {
  const message = isAcpRequestError(cause) ? cause.errorMessage : undefined;
  const isUsageLimit =
    (isAcpRequestError(cause) && cause.code === 1005) ||
    (message !== undefined && USAGE_LIMIT_PATTERN.test(message));
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: isUsageLimit ? "usage_limit" : "provider_error",
  });
}

function resolveZcodeModelId(selection: ModelSelection): string | undefined {
  const selected = selection.model.trim();
  if (selected.length === 0 || selected === ZCODE_DEFAULT_MODEL_SLUG) {
    return undefined;
  }
  return selected;
}

export interface ZcodeAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly resolved: ZcodeResolvedPaths;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function makeZcodeAcpAdapterFlavor(options: ZcodeAdapterV2Options): AcpAdapterV2Flavor {
  const rawMakeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy, processEnvironment, ...runtimeInput } = input;
      const modeValue = zcodeModeValue(runtimePolicy);
      return makeZcodeAcpRuntime({
        ...runtimeInput,
        resolved: options.resolved,
        environment: {
          ...options.environment,
          ...processEnvironment,
          // Align initial bridge mode with T3 policy before `session/set_config_option` runs.
          ZCODE_ACP_MODE: modeValue,
        },
      });
    });
  const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
    rawMakeRuntime(input).pipe(
      Effect.map((runtime): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
        const plans = makeZcodeTodoWritePlans();
        return {
          ...runtime,
          handleSessionUpdate: (handler) =>
            runtime.handleSessionUpdate((notification) => {
              const update = plans(notification);
              return update === undefined ? Effect.void : handler(update);
            }),
        };
      }),
    );

  return {
    driver: ZCODE_DRIVER_KIND,
    runtimeHarness: "ZCode",
    capabilities: ZcodeProviderCapabilitiesV2,
    extraRuntimeInstructions: ZCODE_TASK_PROGRESS_INSTRUCTIONS,
    makeRuntime,
    resolveModelId: resolveZcodeModelId,
    promptFailure: zcodePromptFailure,
    lockSessionModeToPolicy: true,
    sessionConfigForPolicy: (policy) => [
      { id: ZCODE_MODE_CONFIG_ID, value: zcodeModeValue(policy) },
    ],
    permissionDisposition: zcodePermissionDisposition,
    approvalOptions: zcodeApprovalOptions,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeZcodeAdapterV2 = Effect.fn("makeZcodeAdapterV2")(function* (
  options: ZcodeAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeZcodeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type ZcodeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeZcodeAdapterV2Driver = (): ProviderAdapterDriver<
  ZcodeSettings,
  ZcodeAdapterV2DriverEnv
> => ({
  driverKind: ZCODE_DRIVER_KIND,
  configSchema: ZcodeSettings,
  defaultConfig: (): ZcodeSettings => DEFAULT_ZCODE_SETTINGS,
  create: Effect.fn("ZcodeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<ZcodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const platform = yield* HostProcess.Platform;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      const environment = yield* mergeProviderInstanceEnvironment(
        input.environment,
        hostEnvironment,
      );
      const configuredBridge = configuredZcodeBridgePath(input.config, environment);
      const nodeExecutable = isZcodeNodeScriptPath(configuredBridge)
        ? yield* resolveNodeExecutable("ZCode", environment)
        : undefined;
      const resolved = yield* resolveZcodePaths({
        settings: input.config,
        environment,
        homeDirectory,
        platform,
        nodeExecutable,
      });
      return yield* makeZcodeAdapterV2({
        instanceId: input.instanceId,
        resolved,
        environment,
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: ZCODE_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: ZCODE_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: isNodeRuntimeUnavailableError(cause)
                ? cause.message
                : "Failed to create ZCode ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
