import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ProviderInstallState, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { AntigravitySettings } from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import {
  createProviderVersionAdvisory,
  homebrewOwnershipFromCommandPath,
  isNixStoreCommandPath,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
  resolveNodeExecutable,
  resolveSelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as AcpErrors from "effect-acp/errors";

import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProxyFetch, resolveEnvHttpProxy } from "../../outboundHttp.ts";
import {
  antigravityExpandsSkillsConfigHome,
  antigravityModelOptions,
  AntigravityProviderCapabilities,
  antigravityServesT3Code,
  antigravitySessionMode,
  legacyAntigravityFamily,
  OPEN_MODEL_ACCESS_RELEASE,
} from "../acp/AntigravityConfig.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { isLauncherExecutable } from "../localBinaryProbe.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  ANTIGRAVITY_HELPER_RESOURCE_MESSAGE,
  AntigravityHelperResourceError,
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  hasAntigravityStoredCredentials,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  makeAntigravityOAuthCredentialLoader,
  validateAntigravityOAuthCredentials,
} from "../antigravityCredentials.ts";
import type { AntigravityAcpRuntimeInput } from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { AntigravityAdapterRuntimeInput } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  AntigravityProbeIncompatibility,
  makeAntigravityProvider,
} from "../AntigravityProvider.ts";
import { makeAntigravityUsageProbe } from "../antigravityUsageLimits.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { DeferringFailedCheck } from "@t3tools/provider-core/server/managedProvider";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { makeCodexChatGptAuth } from "../CodexChatGptAuth.ts";
import { makeAntigravityRelay } from "../antigravityExternal/AntigravityRelay.ts";
import { makeProviderRelayResolver } from "../antigravityExternal/ProviderRelayResolver.ts";
import {
  ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
  ANTIGRAVITY_RELAY_PLANNER_MODEL_ID,
  canonicalizeAntigravityRelayModel,
  isAntigravityRelayModel,
  relayModelDisplayNames,
} from "../antigravityExternal/RelayCatalogue.ts";
import { resolveRelayConfig } from "../antigravityExternal/RelayConfig.ts";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "../providerStatusCache.ts";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAntigravityHelperResourceError = Schema.is(AntigravityHelperResourceError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";

const INSTALLING_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "downloading",
  "extracting",
  "verifying",
]);

const GOOGLE_DOMAIN_PATTERN =
  /(^|\.)(?:google\.com|googleapis\.com|googleusercontent\.com|gstatic\.com)$/;
const LOCAL_DOMAIN_SUFFIX_PATTERN = /\.(?:local|lan|home|home\.arpa|internal|localdomain|ts\.net)$/;

function isPrivateOrLanIp(hostname: string): boolean {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (ipv4) {
    const [a, b, c, d] = [Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4])];
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 169 && b === 254 && c === 169 && d === 254) return false;
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254)
    );
  }
  return /^(?:f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(bare);
}

function isLocalOrLanNonGoogleHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") {
    return false;
  }
  if (GOOGLE_DOMAIN_PATTERN.test(host)) return false;
  if (isPrivateOrLanIp(host)) return true;
  if (LOCAL_DOMAIN_SUFFIX_PATTERN.test(host)) return true;
  return !host.includes(".") && !host.includes(":");
}

function extractLocalNoProxyHost(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!isLocalOrLanNonGoogleHost(url.hostname)) return undefined;
  return url.host;
}

const manualAntigravityMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER,
  packageName: null,
});

// The runner extends the host env, so the key must be present as undefined to be removed.
function antigravityPathUpdateEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: undefined };
  for (const key of [...Object.keys(env), ...Object.keys(process.env)]) {
    if (key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE") next[key] = undefined;
  }
  return next;
}

function antigravityPathMaintenanceCapabilities(input: {
  readonly executablePath: string;
  readonly latestVersion: string | null;
  readonly lookupLatestVersion: Effect.Effect<string | null>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): ProviderMaintenanceCapabilities {
  return {
    ...makeProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      updateExecutable: input.executablePath,
      updateArgs: ["update"],
      updateLockKey: `${DRIVER}-path:${normalizeCommandPath(input.executablePath)}`,
      updateCommand: "agy update",
      platform: input.platform,
      env: antigravityPathUpdateEnv(input.env),
      latestVersion: input.latestVersion,
      lookupLatestVersion: input.lookupLatestVersion,
    }),
    latestVersionCacheKey: `${DRIVER}-cli-manifest`,
    requireVerifiedLatestVersion: true,
  };
}

function isAntigravityOfficialStandalonePath(input: {
  readonly realCommandPath: string;
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  readonly realUserHome: string;
  readonly localAppData: string | null;
  readonly realLocalAppData: string | null;
  readonly path: Pick<Path.Path, "join">;
}): boolean {
  if (input.platform === "win32") {
    const normalizedReal = normalizeCommandPath(input.realCommandPath);
    const roots = [
      input.localAppData,
      input.realLocalAppData,
      ...(input.localAppData === null
        ? [
            input.path.join(input.userHome, "AppData", "Local"),
            input.path.join(input.realUserHome, "AppData", "Local"),
          ]
        : []),
    ].filter((root): root is string => root !== null);
    return roots.some(
      (root) =>
        normalizedReal === normalizeCommandPath(input.path.join(root, "agy", "bin", "agy.exe")),
    );
  }
  return [
    input.path.join(input.userHome, ".local", "bin", "agy"),
    input.path.join(input.realUserHome, ".local", "bin", "agy"),
  ].some((candidate) => input.realCommandPath === candidate);
}

// Prove standalone ownership before offering `agy update`; leave package-managed, wrapped,
// read-only, or non-standard PATH installs manual-only.
const resolveAntigravityPathMaintenance = Effect.fn(
  "AntigravityDriver.resolveAntigravityPathMaintenance",
)(function* (input: {
  readonly executablePath: string;
  readonly latestVersion: string | null;
  readonly lookupLatestVersion: Effect.Effect<string | null>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}): Effect.fn.Return<ProviderMaintenanceCapabilities> {
  const manual = (installPath?: string) =>
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      ...(installPath ? { installPath } : {}),
    });
  const realCommandPath = yield* input.fileSystem
    .realPath(input.executablePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (realCommandPath === null) {
    return manual(input.executablePath);
  }
  const commandPaths = [input.executablePath, realCommandPath];
  if (
    commandPaths.some(isNixStoreCommandPath) ||
    homebrewOwnershipFromCommandPath(realCommandPath) !== null
  ) {
    return manual(realCommandPath);
  }
  const launcher = yield* isLauncherExecutable({
    realExecutablePath: realCommandPath,
    platform: input.platform,
    fs: input.fileSystem,
    path: input.path,
  });
  if (launcher) {
    return manual(realCommandPath);
  }
  const realUserHome = yield* input.fileSystem
    .realPath(input.userHome)
    .pipe(Effect.orElseSucceed(() => input.userHome));
  const localAppData =
    input.platform === "win32"
      ? Object.entries(input.env)
          .findLast(([key]) => key.toUpperCase() === "LOCALAPPDATA")?.[1]
          ?.trim() || null
      : null;
  const realLocalAppData =
    localAppData === null
      ? null
      : yield* input.fileSystem
          .realPath(localAppData)
          .pipe(Effect.orElseSucceed(() => localAppData));
  if (
    !isAntigravityOfficialStandalonePath({
      realCommandPath,
      platform: input.platform,
      userHome: input.userHome,
      realUserHome,
      localAppData,
      realLocalAppData,
      path: input.path,
    })
  ) {
    return manual(realCommandPath);
  }
  const writable = yield* input.fileSystem.access(realCommandPath, { writable: true }).pipe(
    Effect.andThen(
      input.fileSystem.access(input.path.dirname(realCommandPath), { writable: true }),
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!writable) {
    return manual(realCommandPath);
  }
  return antigravityPathMaintenanceCapabilities({
    executablePath: realCommandPath,
    latestVersion: input.latestVersion,
    lookupLatestVersion: input.lookupLatestVersion,
    env: input.env,
    platform: input.platform,
  });
});

interface AntigravityActiveObservation {
  readonly executable: AntigravityInstallation.AntigravityExecutable;
  readonly pathCompatible: boolean;
  readonly pathMaintenance: ProviderMaintenanceCapabilities | undefined;
}

/**
 * The managed runtime can only move to the release the installation offers, so any other
 * version is behind it, the same rule as the setup section's update button.
 */
function antigravityManagedMaintenanceCapabilities(
  state: ProviderInstallState | undefined,
  run: ProviderMaintenanceManagedAction["run"],
): ProviderMaintenanceCapabilities {
  if (state?.installedVersion == null) return manualAntigravityMaintenance;
  return {
    ...manualAntigravityMaintenance,
    latestVersion: state.version,
    compareVersions: (current, latest) => (current === latest ? 0 : -1),
    managedUpdate: { lockKey: `${DRIVER}-managed`, run },
  };
}

// Route advisories by whichever runtime T3 resolves: standalone PATH `agy` updates via
// `agy update`, other PATH installs stay manual-only, and managed installs use the installer.
function withVersionAdvisory(input: {
  readonly snapshot: ServerProvider;
  readonly state: ProviderInstallState | undefined;
  readonly manifestLatestVersion: string | null;
  readonly activeObservation: AntigravityActiveObservation | undefined;
  readonly relayEnabled: boolean;
  readonly runManagedUpdate: ProviderMaintenanceManagedAction["run"];
}): ServerProvider {
  const { snapshot, state, manifestLatestVersion, activeObservation } = input;
  if (state === undefined) return snapshot;
  if (!input.relayEnabled && activeObservation?.executable.source === "path") {
    const currentVersion = activeObservation.executable.version ?? snapshot.version;
    if (!currentVersion || manifestLatestVersion === null) return snapshot;
    return {
      ...snapshot,
      versionAdvisory: createProviderVersionAdvisory({
        driver: DRIVER,
        currentVersion,
        latestVersion: manifestLatestVersion,
        checkedAt: snapshot.checkedAt,
        maintenanceCapabilities: activeObservation.pathMaintenance ?? manualAntigravityMaintenance,
      }),
    };
  }
  if (state.installedVersion == null || state.version === null) return snapshot;
  // Without an observed runtime (a disabled instance), the version shown is the one last saved,
  // which can be a PATH agy; the managed update then belongs only in the setup section.
  if (
    activeObservation === undefined &&
    snapshot.version !== null &&
    snapshot.version !== state.installedVersion
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: DRIVER,
      currentVersion: state.installedVersion,
      latestVersion: state.version,
      checkedAt: snapshot.checkedAt,
      maintenanceCapabilities: antigravityManagedMaintenanceCapabilities(
        state,
        input.runManagedUpdate,
      ),
    }),
  };
}

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const httpClient = yield* HttpClient.HttpClient;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const selfInvocation = yield* resolveSelfInvocation();
    const driverScope = yield* Effect.scope;
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const relayConfig = resolveRelayConfig(settings, { instanceId });
    const relayEnabled = settings.relayMode !== undefined && settings.relayMode !== "off";
    const runtimeSelection = AntigravityInstallation.antigravityRuntimeSelectionForRelay(
      settings.relayMode,
    );
    const relayBinaryPathIssue =
      relayEnabled && settings.binaryPath.trim() !== ""
        ? "Orchestrator relay uses the T3-managed Antigravity runtime and does not support a custom executable path. Clear the binary path, or turn off Orchestrator relay."
        : null;
    const authConfigIssue = relayConfig.issue ?? antigravityAuthConfigIssue(auth);
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const hostPlatform = platform;
    const architecture = yield* HostProcess.Architecture;
    const processEnvironment = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment),
    );
    const userHome = resolveAntigravityUserHome(platform, processEnvironment, homeDirectory);
    const secretResolver = Option.getOrUndefined(
      yield* Effect.serviceOption(SecretResolver.SecretResolver),
    );
    const serverSecretStore = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore),
    );
    const serverEnvironmentIdentity = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
    );
    const signature = Option.getOrUndefined(yield* Effect.serviceOption(Signature.Signature));
    const readManagedCodexToken =
      serverSecretStore && serverEnvironmentIdentity && signature
        ? (targetInstanceId: typeof instanceId) =>
            makeCodexChatGptAuth({ instanceId: targetInstanceId }).pipe(
              Effect.flatMap((codexAuth) => codexAuth.access),
              Effect.map((credentials) => credentials.accessToken),
              Effect.scoped,
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ServerSecretStore.ServerSecretStore, serverSecretStore),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.provideService(Digest.Digest, digest),
              Effect.provideService(Signature.Signature, signature),
              Effect.provideService(
                ServerEnvironment.ServerEnvironmentIdentity,
                serverEnvironmentIdentity,
              ),
            )
        : undefined;
    const providerRelayExecutor =
      relayConfig.config?.executor.source === "provider" ? relayConfig.config.executor : undefined;
    const providerRelayResolver =
      providerRelayExecutor === undefined ||
      settings.relayMode === undefined ||
      settings.relayMode === "off"
        ? undefined
        : makeProviderRelayResolver({
            ownerInstanceId: instanceId,
            relayMode: settings.relayMode,
            stateDir: host.paths.stateDir,
            getSettings: host.settings.get,
            hostEnvironment,
            homeDirectory,
            platform,
            architecture,
            fileSystem,
            path,
            digest,
            httpClient,
            secretResolver,
            readManagedCodexToken,
          });
    const validateRelayProviderTarget = () =>
      providerRelayResolver && providerRelayExecutor
        ? providerRelayResolver.validate(providerRelayExecutor)
        : Effect.succeed<string | null>(null);
    const instanceScope = yield* Effect.scope;
    const startRelay =
      relayConfig.config === undefined
        ? undefined
        : yield* Effect.cached(
            makeAntigravityRelay(
              relayConfig.config,
              providerRelayResolver
                ? { resolveProviderTarget: providerRelayResolver.resolve }
                : undefined,
            ).pipe(
              Scope.provide(instanceScope),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            ),
          );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
      relayEnabled,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    const textAuthIssue =
      authConfigIssue ??
      (auth.authMethod === "agent-platform" && !auth.apiKey
        ? "Antigravity Agent Platform requires an instance API key for isolated text generation."
        : null);
    const textOAuth =
      auth.authMethod === "oauth-personal" || auth.authMethod === "oauth-business"
        ? {
            profileDirectory,
            authMethod: auth.authMethod,
            platform,
            architecture,
            forTextGeneration: true,
          }
        : undefined;
    const textCredentials = makeAntigravityOAuthCredentialLoader();
    const supportsTextGeneration =
      textAuthIssue !== null
        ? Effect.succeed(false)
        : textOAuth === undefined
          ? Effect.succeed(true)
          : validateAntigravityOAuthCredentials(textOAuth).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
    // Only a session reports whether agy offers Auto, so keep the last answer across restarts.
    const runtimeModesPath = path.join(profileDirectory, "t3-runtime-modes.json");
    const rememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedRuntimeModes(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.map((saved) => saved.modes),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const statusCacheScope = relayEnabled ? "relay" : undefined;
    // The health check does not run a PATH agy, so start from the version and commands last saved.
    const cachedStatus = yield* resolveProviderStatusCachePath({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      scopeKey: statusCacheScope,
    }).pipe(
      Effect.flatMap(readProviderStatusCache),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const rememberedMetadata =
      cachedStatus?.instanceId === instanceId &&
      cachedStatus.driver === DRIVER &&
      cachedStatus.auth.type === auth.authMethod
        ? { version: cachedStatus.version, slashCommands: cachedStatus.slashCommands }
        : undefined;
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const baseContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const continuationIdentity = relayEnabled
      ? {
          driverKind: DRIVER,
          continuationKey: `${baseContinuationIdentity.continuationKey}:relay`,
        }
      : baseContinuationIdentity;
    const reconcileCachedSnapshot = (cached: ServerProvider): ServerProvider | undefined => {
      if (!relayEnabled) {
        const hasRelayModels = cached.models.some((model) => isAntigravityRelayModel(model.slug));
        if (!hasRelayModels) return cached;
        const directModels = cached.models.filter((model) => !isAntigravityRelayModel(model.slug));
        return directModels.length > 0 ? { ...cached, models: directModels } : undefined;
      }
      if (cached.auth.status !== "authenticated") return cached;
      if (!cached.models.some((model) => isAntigravityRelayModel(model.slug))) return undefined;
      if (relayConfig.config === undefined) return cached;
      const names = relayModelDisplayNames(relayConfig.config);
      const plannerPrevious = cached.models.find(
        (model) =>
          canonicalizeAntigravityRelayModel(model.slug) === ANTIGRAVITY_RELAY_PLANNER_MODEL_ID,
      );
      const executorPrevious = cached.models.find(
        (model) =>
          canonicalizeAntigravityRelayModel(model.slug) === ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
      );
      const buildRelayModel = (
        slug: string,
        name: string,
        previous: ServerProvider["models"][number] | undefined,
        isDefault: boolean,
      ): ServerProvider["models"][number] => {
        const {
          isDefault: _isDefault,
          aliases: _aliases,
          ...rest
        } = previous ?? {
          slug,
          name,
          isCustom: false,
          capabilities: null,
        };
        return {
          ...rest,
          slug,
          name,
          isCustom: false,
          ...(isDefault ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] } : {}),
        };
      };
      return {
        ...cached,
        models: [
          buildRelayModel(ANTIGRAVITY_RELAY_PLANNER_MODEL_ID, names.planner, plannerPrevious, true),
          buildRelayModel(
            ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
            names.executor,
            executorPrevious,
            false,
          ),
        ],
      };
    };
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // A custom executable path takes precedence over the managed runtime.
    const managedRuntimeState = installation.state.pipe(
      Effect.map((state) => (settings.binaryPath.trim() === "" ? state : undefined)),
    );
    const updateChecksEnabled = host.settings.get.pipe(
      Effect.map((current) => current.enableProviderUpdateChecks),
      Effect.orElseSucceed(() => true),
    );
    const updateManagedRuntime: ProviderMaintenanceManagedAction["run"] = Effect.fn(
      "AntigravityDriver.updateManagedRuntime",
    )(function* (onProgress) {
      const started = yield* installation.start;
      // Download progress repeats one state many times, so each phase reports once.
      const finished = yield* installation.changes.pipe(
        Stream.takeUntil(
          (state) =>
            state.operationId !== started.operationId || !INSTALLING_PHASES.has(state.phase),
        ),
        Stream.changesWith(
          (previous, next) => previous.phase === next.phase && previous.message === next.message,
        ),
        Stream.tap((state) =>
          state.message !== null && INSTALLING_PHASES.has(state.phase)
            ? onProgress(state.message)
            : Effect.void,
        ),
        Stream.runLast,
        Effect.map(Option.getOrElse(() => started)),
      );
      if (finished.phase !== "succeeded") {
        return yield* new AntigravityInstallation.AntigravityInstallationError({
          operation: "update",
          detail: finished.message ?? "Could not update the Antigravity runtime.",
        });
      }
    });
    let activeObservation: AntigravityActiveObservation | undefined;
    const resolveMaintenance = Effect.gen(function* () {
      const initial = yield* managedRuntimeState;
      if (initial === undefined) return manualAntigravityMaintenance;
      // Resolving can spawn PATH probes; a disabled instance must not launch `agy`.
      if (!settings.enabled) {
        return antigravityManagedMaintenanceCapabilities(initial, updateManagedRuntime);
      }
      const resolved = yield* installation
        .resolve(settings.binaryPath, processEnvironment, runtimeSelection)
        .pipe(Effect.option);
      // Resolving re-reads active.json and can refresh the managed installation state.
      const state = (yield* managedRuntimeState) ?? initial;
      if (Option.isSome(resolved)) {
        if (resolved.value.source === "path") {
          return yield* resolveAntigravityPathMaintenance({
            executablePath: resolved.value.executablePath,
            // Defer to the live channel lookup so a withdrawn or unreachable manifest cannot
            // fall back to a stale cached version during one-click `agy update`.
            latestVersion: null,
            lookupLatestVersion: installation.fetchChannelVersion,
            env: processEnvironment,
            platform: hostPlatform,
            userHome,
            fileSystem,
            path,
          });
        }
        if (resolved.value.source === "managed") {
          return antigravityManagedMaintenanceCapabilities(state, updateManagedRuntime);
        }
        return manualAntigravityMaintenance;
      }
      return antigravityManagedMaintenanceCapabilities(state, updateManagedRuntime);
    });
    const classifyModels = (draft: ServerProviderDraft) =>
      Effect.all([
        currentCatalog,
        managedRuntimeState,
        installation.latestVersion,
        updateChecksEnabled,
      ]).pipe(
        Effect.map(([catalog, state, manifestLatestVersion, checksEnabled]) => {
          const listed = draft.models.map((model) => model.slug);
          const snapshot = stampIdentity(
            // The manifest default can be a runtime 1.3 ID; it marks the listed model it belongs to.
            ModelCatalog.applyModelCatalog(draft, catalog, {
              family: (slug) =>
                listed.includes(slug) ? slug : (legacyAntigravityFamily(listed, slug) ?? slug),
            }),
          );
          // A discarded failed check keeps the ready draft, so keep the observation that produced
          // it; an accepted missing-runtime result marks the draft not installed.
          const observation = draft.installed ? activeObservation : undefined;
          const canInstall =
            installation.supported &&
            settings.binaryPath.trim() === "" &&
            (relayEnabled || !(observation?.pathCompatible ?? false));
          return withVersionAdvisory({
            snapshot: {
              ...snapshot,
              setup: {
                ...snapshot.setup,
                canAuthenticate: snapshot.setup?.canAuthenticate ?? true,
                canInstall,
              },
            },
            state: checksEnabled ? state : undefined,
            manifestLatestVersion: checksEnabled ? manifestLatestVersion : null,
            activeObservation: observation,
            relayEnabled,
            runManagedUpdate: updateManagedRuntime,
          });
        }),
      );

    const collectRelayNoProxyHosts = Effect.fn("AntigravityDriver.collectRelayNoProxyHosts")(
      function* (mcpServers?: AntigravityAdapterRuntimeInput["mcpServers"]) {
        const currentSettings = yield* host.settings.get.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const candidates: Array<string | undefined> = [];
        if (relayConfig.config?.planner.source === "external") {
          candidates.push(relayConfig.config.planner.baseUrl);
        }
        if (relayConfig.config?.executor.source === "external") {
          candidates.push(relayConfig.config.executor.baseUrl);
        }
        if (currentSettings?.magpieGlmQuota) {
          candidates.push(
            currentSettings.magpieGlmQuota.url,
            currentSettings.magpieGlmQuota.gpt?.routeOrigin,
          );
        }
        for (const server of Object.values(currentSettings?.mcpServers ?? {})) {
          if (server.enabled && server.transport.type === "http") {
            candidates.push(server.transport.url);
          }
        }
        for (const server of mcpServers ?? []) {
          if (
            "type" in server &&
            (server.type === "http" || server.type === "sse") &&
            typeof server.url === "string"
          ) {
            candidates.push(server.url);
          }
        }
        const hosts: string[] = [];
        const seen = new Set<string>();
        for (const candidate of candidates) {
          const hostEntry = extractLocalNoProxyHost(candidate);
          if (!hostEntry) continue;
          const key = hostEntry.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          hosts.push(hostEntry);
        }
        return hosts;
      },
    );
    const loadAcpSupport = Effect.tryPromise({
      try: () => import("../acp/AntigravityAcpSupport.ts"),
      catch: (cause) =>
        new ProviderSetupError({
          instanceId,
          operation: "start",
          detail: "Could not load Antigravity's ACP support.",
          cause,
        }),
    });

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      mcpServers?: AntigravityAdapterRuntimeInput["mcpServers"],
      shadowDirectory?: string,
      profileMcpLogFile?: string,
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
        readonly profileMcpNames: ReadonlyArray<string>;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      const configIssue = shadowDirectory === undefined ? authConfigIssue : textAuthIssue;
      if (configIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: configIssue,
        });
      }
      const relayProviderIssue = yield* validateRelayProviderTarget();
      if (relayProviderIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: relayProviderIssue,
        });
      }
      // Thread variables affect the child environment, while health and startup select the same provider executable.
      if (relayBinaryPathIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: relayBinaryPathIssue,
        });
      }
      const executable = yield* installation
        .acquire(settings.binaryPath, processEnvironment, runtimeSelection)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "resolve",
                detail: cause.detail,
                cause,
              }),
          ),
        );
      if (relayEnabled && executable.source !== "managed") {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail:
            "The experimental Orchestrator relay requires the T3-managed Antigravity runtime.",
        });
      }
      const relay =
        startRelay === undefined
          ? undefined
          : yield* startRelay.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSetupError({ instanceId, operation: "start", detail: cause.detail }),
              ),
            );
      const extraNoProxyHosts =
        relay === undefined ? undefined : yield* collectRelayNoProxyHosts(mcpServers);
      let oauth: { readonly accessToken: string; readonly expiresAt: number } | undefined;
      if (shadowDirectory !== undefined && textOAuth !== undefined) {
        const resolve = textCredentials
          .resolve(textOAuth)
          .pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );
        const proxy =
          relay === undefined ? resolveEnvHttpProxy(baseEnv) : { httpsProxy: relay.egressProxy };
        oauth = yield* (
          proxy === undefined
            ? resolve
            : Effect.acquireUseRelease(
                Effect.sync(() => makeProxyFetch(proxy)),
                (client) => Effect.provideService(resolve, FetchHttpClient.Fetch, client.fetch),
                (client) => Effect.promise(() => client.close()),
              )
        ).pipe(
          Effect.map(({ accessToken, expiresAt }) => ({ accessToken, expiresAt })),
          Effect.mapError(
            (error) =>
              new ProviderSetupError({ instanceId, operation: "start", detail: error.detail }),
          ),
        );
      }
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: shadowDirectory ?? profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
        ...(shadowDirectory === undefined
          ? {}
          : { textGeneration: oauth === undefined ? {} : { oauth } }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : isAntigravityHelperResourceError(cause.cause)
              ? new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail: ANTIGRAVITY_HELPER_RESOURCE_MESSAGE,
                  cause,
                })
              : cause,
        ),
      );
      // Read after the profile is prepared: on Windows that copies the user's current mcp_config.json.
      const { readAntigravityProfileMcpNames } = yield* loadAcpSupport;
      const profileMcpNames = yield* readAntigravityProfileMcpNames(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const logFile =
        profileMcpLogFile === undefined
          ? undefined
          : yield* fileSystem
              .makeDirectory(path.dirname(profileMcpLogFile), { recursive: true })
              .pipe(
                Effect.as(profileMcpLogFile),
                Effect.orElseSucceed(() => undefined),
              );
      return {
        executable,
        profileMcpNames,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv,
          auth,
          relay:
            relay === undefined
              ? undefined
              : {
                  ...relay,
                  ...(extraNoProxyHosts && extraNoProxyHosts.length > 0
                    ? { extraNoProxyHosts }
                    : {}),
                },
          logFile,
        }),
      };
    });

    const runtimeIncompatibility = Effect.fn("AntigravityDriver.runtimeIncompatibility")(function* (
      executable: AntigravityInstallation.AntigravityExecutable,
      version: string | null | undefined,
    ) {
      if (!version) return;
      const advisory = yield* installation.compatibility(version);
      const action =
        executable.source === "managed"
          ? "Update it in Antigravity setup"
          : `Update the Antigravity executable at ${executable.executablePath}`;
      const refused = brokenRuntimeError({
        instanceId,
        name: "Antigravity",
        version,
        advisory,
        action,
      });
      if (refused) return refused;
      if (!antigravityServesT3Code(version)) {
        return new ProviderSetupError({
          instanceId,
          operation: "runtime",
          detail: `Antigravity ${version} only serves allowlisted editors, not T3 Code. ${action} to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer, then retry.`,
        });
      }
    });

    const externalExecutableIdentity = Effect.fn("AntigravityDriver.externalExecutableIdentity")(
      function* (executablePath: string) {
        const target = yield* fileSystem.realPath(executablePath);
        const info = yield* fileSystem.stat(target);
        return {
          executablePath,
          target,
          device: info.dev,
          inode: info.ino.valueOrUndefined,
          size: info.size,
          modifiedAt: info.mtime.valueOrUndefined?.getTime(),
        };
      },
      Effect.orElseSucceed(() => undefined),
    );
    let nextExternalAttempt = 0;
    let completedExternalAttempt = 0;
    type ExternalExecutableIdentity = NonNullable<
      Effect.Success<ReturnType<typeof externalExecutableIdentity>>
    >;
    let rejectedExternalRuntime:
      | { readonly identity: ExternalExecutableIdentity; readonly version: string }
      | undefined;

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterRuntimeInput,
      shadowDirectory?: string,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const { processEnvironment: threadEnvironment, profileMcpLogFile, ...runtimeInput } = input;
      const { executable, spawn, profileMcpNames } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment },
        runtimeInput.mcpServers,
        shadowDirectory,
        profileMcpLogFile,
      );
      const { makeAntigravityAcpRuntime } = yield* loadAcpSupport;
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
        profileMcpNames,
        ...(shadowDirectory === undefined
          ? {}
          : { authenticateEagerly: textOAuth === undefined, authenticateOnAuthRequired: false }),
      });
      const startCompatible = Effect.fn("AntigravityDriver.startCompatible")(function* () {
        // A launcher can select a different runtime based on the thread's environment.
        const observeVersion = executable.version === null && threadEnvironment === undefined;
        const attempt = observeVersion ? ++nextExternalAttempt : 0;
        const identity = observeVersion
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
        const version = (yield* runtime.initialize()).agentInfo?.version;
        const refused = yield* runtimeIncompatibility(executable, version);
        // An unversioned or late handshake cannot supersede a known version.
        if (version && identity && attempt > completedExternalAttempt) {
          completedExternalAttempt = attempt;
          rejectedExternalRuntime = refused ? { identity, version } : undefined;
        }
        if (refused) {
          return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
        }
        return yield* runtime.start();
      });
      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: () =>
          startCompatible().pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              shadowDirectory === undefined &&
              runtimeInput.onAuthorizationUrl === undefined &&
              isAntigravitySignInRequiredError(cause)
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      };
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
                cause,
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores T3's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
                cause,
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
      const resolvedLogin = yield* resolveSpawnCommand(spawn.command, [...spawn.args, "--login"], {
        env,
      }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolvedLogin.command, resolvedLogin.args, {
            cwd,
            env,
            extendEnv: false,
            shell: resolvedLogin.shell,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          if (Number(exitCode) !== 0) {
            return yield* failed(
              "Antigravity could not finish Google sign-in. Start sign-in again.",
            );
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
    ) {
      yield* provider.onSessionStarted(started);
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions, { fromCatalogProbe: true });
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands)
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Thinking levels differ per model and are reported only for the selected one.
      const configOptions = started.sessionSetupResult.configOptions ?? [];
      const current = configOptions.find((option) => option.id === "model")?.currentValue;
      const otherModels = antigravityModelOptions(configOptions).filter(
        (model) => model.value !== current,
      );
      if (typeof current === "string" && otherModels.length > 0) {
        for (const model of otherModels) {
          yield* runtime.setModel(model.value).pipe(Effect.ignore);
        }
        yield* runtime.setModel(current).pipe(Effect.ignore);
      }
      yield* runtime.drainEvents;
    }, Effect.scoped);

    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      // A new sign-in may be another account; drop any in-flight quota read first.
      onAuthenticated: (started, runtime) =>
        Effect.suspend(() => provider.onSignedIn).pipe(
          Effect.andThen(publishCatalog(started, runtime)),
        ),
      onSignedOut: Effect.suspend(() => provider.onSignedOut),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    // Health checks must not open an ACP session; PATH agy only runs a cached --version / acp --help probe.
    const probe = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const relayProviderIssue = yield* validateRelayProviderTarget();
      if (relayProviderIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: relayProviderIssue,
        });
      }
      if (relayBinaryPathIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: relayBinaryPathIssue,
        });
      }
      // Rate-limited and gated on the update-checks setting inside the installation. Runs before
      // resolution, so a managed runtime this release refuses is still offered its update.
      const managedState = yield* managedRuntimeState;
      const checkedBeforeResolve = managedState?.installedVersion != null;
      if (checkedBeforeResolve) {
        yield* Effect.forkIn(installation.checkForUpdate, driverScope);
      }
      // A deferred periodic failure may be discarded with the ready draft kept, so it keeps the
      // observation that produced that draft. Accepted failures replace it.
      const deferringFailure = yield* DeferringFailedCheck;
      const executable = yield* installation
        .resolve(settings.binaryPath, processEnvironment, runtimeSelection)
        .pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (!deferringFailure) activeObservation = undefined;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "resolve",
                detail: cause.detail,
                cause,
              }),
          ),
        );
      if (relayEnabled && executable.source !== "managed") {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail:
            "The experimental Orchestrator relay requires the T3-managed Antigravity runtime.",
        });
      }
      const pathMaintenance =
        executable.source === "path"
          ? yield* resolveAntigravityPathMaintenance({
              executablePath: executable.executablePath,
              latestVersion: null,
              lookupLatestVersion: installation.fetchChannelVersion,
              env: processEnvironment,
              platform: hostPlatform,
              userHome,
              fileSystem,
              path,
            })
          : undefined;
      if (managedState !== undefined && executable.source === "path" && !checkedBeforeResolve) {
        yield* Effect.forkIn(installation.checkForUpdate, driverScope);
      }
      const previousRejection = rejectedExternalRuntime;
      const identity =
        executable.version === null && previousRejection
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
      const rememberedVersion =
        rejectedExternalRuntime && Equal.equals(rejectedExternalRuntime.identity, identity)
          ? rejectedExternalRuntime.version
          : undefined;
      const invalidatedVersion =
        previousRejection &&
        previousRejection === rejectedExternalRuntime &&
        identity &&
        rememberedVersion === undefined
          ? previousRejection.version
          : undefined;
      if (invalidatedVersion !== undefined || executable.version !== null) {
        rejectedExternalRuntime = undefined;
      }
      const version = executable.version ?? rememberedVersion;
      if (version) {
        const refused = yield* runtimeIncompatibility(executable, version);
        if (refused) {
          if (!deferringFailure) {
            activeObservation = { executable, pathCompatible: false, pathMaintenance };
          }
          return yield* new AntigravityProbeIncompatibility({ version, detail: refused.detail });
        }
      }
      activeObservation = {
        executable,
        pathCompatible: executable.source === "path" && executable.version !== null,
        pathMaintenance,
      };
      // Every session's profile needs Node.js for its browser helper; see prepareAntigravityProfile.
      yield* resolveNodeExecutable("Antigravity sign-in", processEnvironment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
              cause,
            }),
        ),
      );
      return {
        protocolVersion: 1,
        ...(invalidatedVersion === undefined ? {} : { invalidatedVersion }),
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: version ?? "unknown",
        },
      };
    });

    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory,
      authMethod: auth.authMethod,
      environment: processEnvironment,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      resolveMaintenance,
      canInstall: installation.supported && settings.binaryPath.trim() === "",
      snapshotInputChanges: Stream.merge(
        Stream.merge(
          installation.changes.pipe(
            Stream.changesWith(
              (previous, next) =>
                previous.version === next.version &&
                previous.installedVersion === next.installedVersion,
            ),
          ),
          installation.latestVersionChanges.pipe(Stream.changes),
        ),
        host.settings.changes.pipe(
          Stream.map((current) => current.enableProviderUpdateChecks),
          Stream.changes,
          Stream.tap((checksEnabled) =>
            checksEnabled
              ? managedRuntimeState.pipe(
                  Effect.flatMap((state) =>
                    state !== undefined &&
                    (state.installedVersion != null ||
                      activeObservation?.executable.source === "path")
                      ? Effect.forkIn(installation.checkForUpdate, driverScope)
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
      probe,
      probeUsage: usage.probe,
      usageAccess,
      clearUsage: usage.clear.pipe(Effect.andThen(textCredentials.clear)),
      readAccountEmail: usage.accountEmail,
      canWarmUpCatalog:
        authConfigIssue !== null || relayBinaryPathIssue !== null
          ? Effect.succeed(false)
          : validateRelayProviderTarget().pipe(
              Effect.flatMap((issue) =>
                issue !== null
                  ? Effect.succeed(false)
                  : hasAntigravityStoredCredentials({ profileDirectory, auth }).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    ),
              ),
            ),
      warmUpCatalog: Effect.suspend((): Effect.Effect<void, ProviderDriverError> =>
        runRefreshModels(),
      ),
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
      rememberRuntimeModes: (modes) =>
        writeFileStringAtomically({
          filePath: runtimeModesPath,
          contents: encodeRememberedRuntimeModes({ authMethod: auth.authMethod, modes }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
        ),
      ...(rememberedMetadata ? { rememberedMetadata } : {}),
      supportsTextGeneration,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    // The alias requests the model the picker shows as the default. The manifest default covers a
    // snapshot that has no default yet.
    const defaultModel = Effect.all([provider.snapshot.getSnapshot, currentCatalog]).pipe(
      Effect.map(
        ([snapshot, catalog]) =>
          snapshot.models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))
            ?.slug ?? catalog?.defaultChatModel,
      ),
    );
    const supportsNativeGoals = provider.snapshot.getSnapshot.pipe(
      Effect.map(
        (snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true,
      ),
    );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER,
      checksVersionAtHandshake: true,
      getCapabilities: () =>
        supportsNativeGoals.pipe(
          Effect.map((nativeGoals) => ({
            ...AntigravityProviderCapabilities,
            turns: {
              ...AntigravityProviderCapabilities.turns,
              supportsNativeGoals: nativeGoals,
            },
          })),
        ),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () =>
        Promise.all([
          import("../../orchestration-v2/Adapters/AntigravityAdapter.ts"),
          import("@t3tools/provider-acp/server/nativeLogging"),
        ]),
      create: Effect.fn("AntigravityDriver.createAdapter")(function* ([
        { makeAntigravityAdapter },
        { makeAcpNativeLoggerFactory },
      ]) {
        const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
        return yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation,
          environment: processEnvironment,
          makeRuntime,
          withProcess: authFlow.withProcess,
          defaultModel,
          models: Effect.map(provider.snapshot.getSnapshot, (snapshot) => snapshot.models),
          supportsNativeGoals,
          profileDirectory,
          onSessionStarted: (started, cwd, session) =>
            provider
              .onSessionStarted(started, cwd, session)
              .pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
          onSessionEvent: (event, cwd) => {
            if (event._tag === "ConfigOptionsUpdated") {
              return provider.onConfigOptionsUpdated(event.configOptions);
            }
            return event._tag === "AvailableCommandsUpdated"
              ? provider.onAvailableCommands(event.availableCommands, cwd)
              : Effect.void;
          },
          continuationRequests,
          nativeLogging: (threadId) =>
            makeNativeLogger({
              nativeEventLogger: loggers.native,
              provider: DRIVER,
              threadId,
            }),
        });
      }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER,
      load: Effect.promise(() => import("../../textGeneration/AntigravityTextGeneration.ts")).pipe(
        Effect.flatMap(({ makeAntigravityTextGeneration }) =>
          makeAntigravityTextGeneration({
            defaultModel,
            withProcess: authFlow.withProcess,
            makeRuntime: (cwd, shadowDirectory) =>
              makeRuntime({ cwd, mcpServers: [] }, shadowDirectory),
          }),
        ),
      ),
    });

    const runRefreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause)
          ? provider.onAuthRequired
          : // The health check reports setup failures too, so re-run it to put this one on the card.
            cause._tag === "ProviderSetupError"
            ? provider.snapshot.refresh
            : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );
    const refreshModels = () =>
      provider.cancelCatalogWarmup.pipe(Effect.andThen(runRefreshModels()));

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      statusCacheScope,
      reconcileCachedSnapshot,
      snapshot: provider.snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({
              cwd,
              userHome,
              profileDirectory,
              // Only the version the last health check read from this executable counts: the
              // cached status may describe a binary that has since been replaced.
              expandsHome: antigravityExpandsSkillsConfigHome(
                activeObservation?.executable.version,
              ),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      invalidateCaches: installation.invalidateUpdateCheck,
      refreshModels,
      warmUpModels: provider.warmUpModels,
    } satisfies ProviderInstance;
  }),
};
