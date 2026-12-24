import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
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
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import { ANTIGRAVITY_CLI_TOKEN_FILE } from "../antigravityCredentials.ts";
import {
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const outdatedManagedRuntime: ProviderInstallState = {
  ...noManagedRuntime,
  version: "1.5.18",
  installedVersion: "1.5.17",
  canRemove: true,
};

const makeTestInstallation = (
  managedDirectory: string,
  overrides: Partial<AntigravityInstallation.AntigravityInstallation["Service"]> = {},
): AntigravityInstallation.AntigravityInstallation["Service"] =>
  AntigravityInstallation.AntigravityInstallation.of({
    managedDirectory,
    supported: true,
    resolve: () => Effect.die("unused"),
    acquire: () => Effect.die("unused"),
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolveCompatiblePath: () => Effect.succeed(null),
    start: Effect.succeed(noManagedRuntime),
    cancel: () => Effect.succeed(noManagedRuntime),
    state: Effect.succeed(noManagedRuntime),
    changes: Stream.make(noManagedRuntime),
    latestVersion: Effect.succeed(null),
    latestVersionChanges: Stream.make(null),
    checkForUpdate: Effect.void,
    fetchChannelVersion: Effect.succeed(null),
    invalidateUpdateCheck: Effect.void,
    remove: () => Effect.void,
    ...overrides,
  });

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly enabled?: boolean;
    readonly config?: Partial<AntigravitySettings>;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    /** Provider status saved by an earlier server run. */
    readonly statusCache?: (instanceId: ProviderInstanceId) => ServerProvider;
    readonly relayStatusCache?: (instanceId: ProviderInstanceId) => ServerProvider;
    readonly pathRuntime?: boolean;
    readonly installState?: ProviderInstallState;
    /** The states an install started by `start` passes through, the first one included. */
    readonly installSteps?: ReadonlyArray<ProviderInstallState>;
    readonly globalConfig?: boolean;
    /** Replaces the chat default that the bundled manifest names. */
    readonly defaultChatModel?: string;
    /** Whether the user allows usage reads. Absent leaves the driver default. */
    readonly usageAccess?: Effect.Effect<boolean>;
    /** Write a Google token so `agy usage` would run if the driver probed. */
    readonly signedIn?: boolean;
    /** Version reported by the acquired executable for usage-probe tests. */
    readonly usageVersion?: string;
    /** stdout for `agy usage --json`; omitted, the stub rejects the subcommand. */
    readonly usageStdout?: string;
  } = {},
) {
  const { usageStdout } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const bundledCatalog = yield* ModelCatalog.ModelCatalog;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const userHome = path.join(root, "home");
  // Ends with the vendor CLI folder, so the driver appends nothing whatever the host PATH holds.
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}:${userHome}/.local/bin`;
  yield* fs.makeDirectory(userHome);
  const hooks = '{"hooks":{"SessionStart":[{"command":"fixture-hook"}]}}';
  const mcp = '{"mcpServers":{"example":{"command":"fixture-mcp"}}}';
  if (options.globalConfig) {
    const globalConfig = path.join(userHome, ".gemini", "config");
    yield* fs.makeDirectory(path.join(globalConfig, "skills"), { recursive: true });
    yield* fs.writeFileString(path.join(globalConfig, "hooks.json"), hooks);
    yield* fs.writeFileString(path.join(globalConfig, "mcp_config.json"), mcp);
    const profileConfig = path.join(profileDirectory, "config");
    yield* fs.makeDirectory(profileConfig, { recursive: true });
    yield* fs.writeFileString(path.join(profileConfig, "hooks.json"), hooks);
  }
  const writeCliToken = Effect.fn("AntigravityDriverTest.writeCliToken")(function* (
    sourceProfile: string,
    expiry = "2099-01-01T00:00:00Z",
  ) {
    const directory = path.join(sourceProfile, "antigravity-acp");
    const tokenPath = path.join(directory, ANTIGRAVITY_CLI_TOKEN_FILE);
    const original = JSON.stringify({
      token: { access_token: "fixture-access", refresh_token: "fixture-refresh", expiry },
      id_token_email: "fixture@example.com",
    });
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(tokenPath, original);
    return { tokenPath, original };
  });

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        usageStdout === undefined
          ? `if [ "$3" = "usage" ]; then echo 'Error: unexpected argument "usage".' >&2; exit 1; fi`
          : `if [ "$3" = "usage" ]; then printf '%s\\n' ${shellQuote(usageStdout)}; exit 0; fi`,
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export T3_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    spawnErrorCode: string | undefined;
  } = {
    selected: first,
    failResolution: false,
    spawnErrorCode: undefined,
  };
  if (options.usageVersion !== undefined) {
    controls.selected = { ...controls.selected, version: options.usageVersion };
  }
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const resolveSelections: Array<string | undefined> = [];
  const acquireSelections: Array<string | undefined> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    shadow?: {
      readonly entries: ReadonlyArray<string>;
      readonly authEntries: ReadonlyArray<string>;
      readonly settings: unknown;
      readonly token: string | undefined;
      readonly tokenMode: number | undefined;
    };
    agent: boolean;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const installState = yield* SubscriptionRef.make(options.installState ?? noManagedRuntime);
  const manifestVersion = yield* SubscriptionRef.make<string | null>(
    options.installState?.version ?? null,
  );
  const updateChecked = yield* Deferred.make<void>();
  let updateCheckInvalidations = 0;
  const installSteps = options.installSteps ?? [];
  const installation = makeTestInstallation(root, {
    state: SubscriptionRef.get(installState),
    changes:
      installSteps.length > 0
        ? Stream.fromIterable(installSteps)
        : SubscriptionRef.changes(installState),
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    start: Effect.succeed(installSteps[0] ?? noManagedRuntime),
    checkForUpdate: Deferred.succeed(updateChecked, undefined).pipe(Effect.asVoid),
    fetchChannelVersion: SubscriptionRef.get(manifestVersion),
    invalidateUpdateCheck: Effect.sync(() => {
      updateCheckInvalidations += 1;
    }),
    resolve: (_binaryPath, _environment, selection) =>
      Effect.gen(function* () {
        resolveSelections.push(selection);
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        if (selection === "managed-only" && controls.selected.source !== "managed") {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "The T3-managed Antigravity runtime is not installed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment, selection) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        acquireSelections.push(selection);
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        if (selection === "managed-only" && controls.selected.source !== "managed") {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "The T3-managed Antigravity runtime is not installed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      if (controls.spawnErrorCode !== undefined) {
        return yield* PlatformError.systemError({
          _tag: "Unknown",
          module: "ChildProcess",
          method: "spawn",
          cause: Object.assign(new Error(`spawn node ${controls.spawnErrorCode}`), {
            code: controls.spawnErrorCode,
          }),
        });
      }
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      const geminiHome = env("GEMINI_HOME");
      const agent = agentExecutables.has(command.command);
      let shadow:
        | {
            readonly entries: ReadonlyArray<string>;
            readonly authEntries: ReadonlyArray<string>;
            readonly settings: unknown;
            readonly token: string | undefined;
            readonly tokenMode: number | undefined;
          }
        | undefined;
      if (
        agent &&
        geminiHome &&
        path.basename(geminiHome).startsWith("t3-antigravity-text-profile-")
      ) {
        const authDir = path.join(geminiHome, "antigravity-acp");
        const tokenPath = path.join(authDir, ANTIGRAVITY_CLI_TOKEN_FILE);
        const hasToken = yield* fs.exists(tokenPath);
        shadow = {
          entries: yield* fs.readDirectory(geminiHome),
          authEntries: yield* fs.readDirectory(authDir),
          settings: JSON.parse(
            yield* fs.readFileString(path.join(authDir, "settings.json")),
          ) as unknown,
          token: hasToken ? yield* fs.readFileString(tokenPath) : undefined,
          tokenMode: hasToken ? (yield* fs.stat(tokenPath)).mode & 0o777 : undefined,
        };
      }
      const handle = yield* spawner.spawn(command);
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: geminiHome,
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        ...(shadow === undefined ? {} : { shadow }),
        agent,
        handle,
      });
      return handle;
    }),
  );
  if (options.statusCache) {
    yield* writeProviderStatusCache({
      filePath: path.join(config.providerStatusCacheDir, `${instanceId}.json`),
      provider: options.statusCache(instanceId),
    });
  }
  if (options.relayStatusCache) {
    yield* writeProviderStatusCache({
      filePath: path.join(config.providerStatusCacheDir, `${instanceId}.relay.json`),
      provider: options.relayStatusCache(instanceId),
    });
  }
  if (options.signedIn) {
    const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: "fixture-token",
          refresh_token: "fixture-refresh",
          expiry: "2099-01-01T00:00:00Z",
        },
        auth_method: "oauth-personal",
        id_token_email: "person@example.com",
      }),
    );
  }
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    ...(options.usageAccess !== undefined ? { usageAccess: options.usageAccess } : {}),
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "T3_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      { name: "HOME", value: userHome },
      { name: "USERPROFILE", value: userHome },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
    Effect.provideService(
      ModelCatalog.ModelCatalog,
      options.defaultChatModel === undefined
        ? bundledCatalog
        : ModelCatalog.ModelCatalog.of({
            ...bundledCatalog,
            current: () =>
              Effect.succeed({ models: [], defaultChatModel: options.defaultChatModel }),
          }),
    ),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.shadow && launch.profileDirectory) {
        expect(yield* fs.exists(launch.profileDirectory)).toBe(false);
      }
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    writeCliToken,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    installState,
    updateChecked,
    updateCheckInvalidations: () => updateCheckInvalidations,
    acquisitions,
    resolveSelections,
    acquireSelections,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected quota request")),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes and preserves chat configuration while generating text in a clean OAuth profile",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          globalConfig: true,
          environment: [
            { name: "T3_ACP_SESSION_ID", value: "047c42f6-607b-44db-bfbe-f83b67e9e8b1" },
            { name: "T3_ACP_PROMPT_RESPONSE_TEXT", value: '{"title":"Fixture title"}' },
          ],
        });
        const { tokenPath, original } = yield* h.writeCliToken(h.profileDirectory);
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        const refreshMethods = [
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ];
        expect(requests.map((request) => request.method)).toEqual([
          ...refreshMethods,
          ...refreshMethods,
        ]);
        // Each refresh reads the other model's levels, then restores the model it started on.
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        expect(
          yield* h.instance.textGeneration.generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          }),
        ).toEqual({ title: "Fixture title" });
        const textLaunch = h.launches.at(-1);
        if (!textLaunch?.profileDirectory || !textLaunch.shadow) {
          return yield* Effect.die("The text helper did not use an isolated profile.");
        }
        expect(textLaunch.args).toEqual([
          "acp",
          "--gemini-dir",
          textLaunch.profileDirectory,
          "--app-data-dir",
          "antigravity-acp",
        ]);
        expect(textLaunch.profileDirectory).not.toBe(textLaunch.cwd);
        expect(textLaunch.shadow).toEqual({
          entries: ["antigravity-acp"],
          authEntries: expect.arrayContaining(["settings.json", ANTIGRAVITY_CLI_TOKEN_FILE]),
          settings: { auth: { type: "oauth-personal" } },
          token: JSON.stringify({
            token: { access_token: "fixture-access", expiry: "2099-01-01T00:00:00.000Z" },
          }),
          tokenMode: 0o600,
        });
        expect(yield* h.fs.exists(textLaunch.profileDirectory)).toBe(false);
        expect(yield* h.fs.readFileString(tokenPath)).toBe(original);
        expect(yield* h.fs.readDirectory(h.path.join(h.profileDirectory, "config"))).toEqual(
          expect.arrayContaining(["mcp_config.json", "hooks.json", "skills.json"]),
        );
        expect(
          (yield* h.readRequests).slice(requests.length).map((request) => request.method),
        ).toEqual(expect.not.arrayContaining(["auth/login"]));
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "references linked global skills without widening permissions in any runtime mode",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped();
        const skillSource = path.join(userHome, "dotfiles", "skills", "review");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        yield* fs.makeDirectory(skillSource, { recursive: true });
        yield* fs.writeFileString(path.join(skillSource, "SKILL.md"), "---\nname: review\n---\n");
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.symlink(skillSource, path.join(configSkills, "review"));
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: userHome }] });
        const workspace = yield* fs.makeTempDirectoryScoped();
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of [
          "full-access",
          "auto-accept-edits",
          "auto",
          "approval-required",
        ] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          // agy denies skill reads through profile config links that point outside --gemini-dir.
          expect(
            yield* decodeJson(
              yield* fs.readFileString(path.join(h.profileDirectory, "config", "skills.json")),
            ),
          ).toEqual({
            entries: [{ path: configSkills }],
          });
          expect(
            yield* decodeJson(
              yield* fs.readFileString(
                path.join(h.profileDirectory, "antigravity-acp", "settings.json"),
              ),
            ),
          ).not.toHaveProperty("permissions");
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
            "--log-file",
            expect.stringMatching(/[/\\]antigravity-acp[/\\]log[/\\]acp-server-t3-[^/\\]+\.log$/),
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own T3 thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3CODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "T3_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "T3_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-environment-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          T3CODE_THREAD_ID: threadId,
          T3_ACP_MCP_ENDPOINT: endpoint,
          T3_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          T3_ACP_MCP_NODE: process.execPath,
          T3_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          T3CODE_THREAD_ID: "thread-antigravity-ambient",
          T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          T3_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          T3_ACP_MCP_NODE: "/ambient/node",
          T3_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "says system resources are unavailable when the OS refuses to launch the browser helper",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.controls.spawnErrorCode = "EAGAIN";
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* h.instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("thread-antigravity-no-resources"),
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-no-resources"),
            modelSelection,
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: h.profileDirectory,
            }),
          })
          .pipe(Effect.scoped, Effect.flip);
        expect(knownProviderFailureMessage(error)).toBe(
          "Antigravity's helper process could not start because system resources are temporarily unavailable. Try again shortly.",
        );
        expect(Cause.pretty(Cause.fail(error))).toContain("spawn node EAGAIN");
      }),
  );

  // 1.5.0 offers Claude and GPT only to allowlisted editors such as Zed, so the manifest rates it broken.
  for (const agentVersion of ["1.4.5", "1.5.0"] as const) {
    it.effect.skipIf(windowsHost)(
      `refuses to open a session on a PATH executable at ${agentVersion}`,
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness();
          const old = yield* h.makeExecutable("runtime old", { agentVersion });
          h.controls.selected = { ...old, source: "path", version: null };
          const threadId = ThreadId.make("thread-antigravity-old-runtime");
          const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
          const error = yield* Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* h.fs.makeTempDirectoryScoped({
                prefix: "t3-ag-old-runtime-",
              });
              const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-old-runtime",
                ),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }),
          ).pipe(Effect.flip);
          const message = `Antigravity ${agentVersion} does not work with this T3 Code release. Update the Antigravity executable at ${old.executablePath} to >=1.5.22 <2, then retry.`;
          expect(knownProviderFailureMessage(error)).toBe(message);
          expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
          const methods = (yield* h.readRequests).map((request) => request.method);
          expect(methods).toContain("initialize");
          expect(methods).not.toContain("session/new");
          yield* h.assertClosed;
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps text generation unavailable without a usable OAuth token",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const generate = h.instance.textGeneration.generateThreadTitle({
          cwd: h.profileDirectory,
          message: "Name this thread",
          modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
        });
        expect((yield* h.instance.snapshot.getSnapshot).supportsTextGeneration).toBe(false);
        const launches = h.launches.length;
        expect((yield* generate.pipe(Effect.flip)).detail).toContain("file-backed OAuth");
        yield* h.writeCliToken(h.profileDirectory, "1970-01-01T00:00:00Z");
        expect((yield* h.instance.snapshot.refresh).supportsTextGeneration).toBe(false);
        expect((yield* generate.pipe(Effect.flip)).detail).toContain("has expired");
        expect(h.launches).toHaveLength(launches);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "uses the instance API key in the isolated helper environment",
    () =>
      Effect.gen(function* () {
        for (const [authMethod, key] of [
          ["gemini-api-key", "GEMINI_API_KEY"],
          ["agent-platform", "GOOGLE_API_KEY"],
        ] as const) {
          const h = yield* makeHarness({
            config: { authMethod, apiKey: "fixture-api-key" },
            environment: [
              { name: "T3_ACP_SESSION_ID", value: "047c42f6-607b-44db-bfbe-f83b67e9e8b1" },
              { name: "T3_ACP_PROMPT_RESPONSE_TEXT", value: '{"title":"Fixture title"}' },
            ],
          });
          yield* h.refresh();
          expect((yield* h.instance.snapshot.getSnapshot).supportsTextGeneration).toBe(true);
          expect(
            yield* h.instance.textGeneration.generateThreadTitle({
              cwd: h.profileDirectory,
              message: "Name this thread",
              modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
            }),
          ).toEqual({ title: "Fixture title" });
          const launch = h.launches.at(-1);
          expect(launch?.credentialKeys).toEqual([key]);
          expect(launch?.environment[key]).toBe("fixture-api-key");
          expect(launch?.shadow).toEqual({
            entries: ["antigravity-acp"],
            authEntries: ["settings.json"],
            settings: { auth: { type: authMethod } },
            token: undefined,
            tokenMode: undefined,
          });
          yield* h.assertClosed;
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "reports an outdated managed runtime as a provider update (#43402)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ installState: outdatedManagedRuntime });
        h.controls.selected = yield* h.makeExecutable("1.5.17", { agentVersion: "1.5.17" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.versionAdvisory?.status).toBe("behind_latest");
        expect(snapshot.versionAdvisory?.latestVersion).toBe("1.5.18");
        expect(snapshot.versionAdvisory?.canUpdate).toBe(true);
        // An install replaces the runtime before the next probe reads its version.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.18",
        });
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe("current");
        yield* h.instance.invalidateCaches ?? Effect.void;
        expect(h.updateCheckInvalidations()).toBe(1);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "routes outdated standalone PATH agy updates through agy update even when an older managed runtime exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
        const standalonePath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(standalonePath), { recursive: true });
        yield* fs.writeFileString(standalonePath, "\x7fELF-fake-agy", { mode: 0o755 });
        const realStandalonePath = yield* fs.realPath(standalonePath);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...outdatedManagedRuntime,
            installedVersion: "1.5.10",
            version: "1.5.18",
          },
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.version).toBe("1.5.11");
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toMatchObject({
          status: "behind_latest",
          currentVersion: "1.5.11",
          latestVersion: "1.5.18",
          canUpdate: true,
          updateCommand: "agy update",
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeUndefined();
        expect(maintenance.latestVersion).toBeNull();
        expect(maintenance.requireVerifiedLatestVersion).toBe(true);
        expect(yield* maintenance.lookupLatestVersion ?? Effect.succeed(null)).toBe("1.5.18");
        expect(maintenance.update).toMatchObject({
          executable: realStandalonePath,
          args: ["update"],
          command: "agy update",
        });
        // Present as undefined so the runner's extendEnv spawn removes a host value.
        expect(Object.hasOwn(maintenance.update?.env ?? {}, "AGY_CLI_DISABLE_AUTO_UPDATE")).toBe(
          true,
        );
        expect(maintenance.update?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();

        // A PATH agy at the manifest version stays current even if a newer managed build pins
        // installer state.version above the manifest.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.20",
          version: "1.5.20",
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.18",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "current",
          latestVersion: "1.5.18",
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "a disabled instance does not pair the remembered PATH version with the managed runtime's update (#59214)",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const managedBehind: ProviderInstallState = {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.26",
          version: "1.6.0",
        };
        const h = yield* makeHarness({ installState: managedBehind });
        h.controls.selected = {
          ...(yield* h.makeExecutable("path-agy", { agentVersion: "1.6.0" })),
          source: "path",
          version: "1.6.0",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        const enabled = yield* h.instance.snapshot.getSnapshot;
        expect(enabled.version).toBe("1.6.0");
        expect(enabled.versionAdvisory?.status).not.toBe("behind_latest");
        yield* writeProviderStatusCache({
          filePath: yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: h.instance.instanceId,
          }),
          provider: enabled,
        });

        const disabled = yield* AntigravityDriver.create({
          instanceId: h.instance.instanceId,
          displayName: "Google test account",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provideService(
            AntigravityInstallation.AntigravityInstallation,
            makeTestInstallation(config.stateDir, {
              state: Effect.succeed(managedBehind),
              latestVersion: Effect.succeed("1.6.0"),
            }),
          ),
        );
        const snapshot = yield* disabled.snapshot.getSnapshot;
        // The provider card draws the update arrow beside `snapshot.version`, so both must
        // describe the same installation.
        expect(snapshot.versionAdvisory?.currentVersion ?? snapshot.version).toBe(snapshot.version);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "expands ~ in the user's skills.json only for a checked agy that does so",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
        const skillDirectory = path.join(fakeHome, ".agents", "skills", "yagni");
        const configDirectory = path.join(fakeHome, ".gemini", "config");
        yield* fs.makeDirectory(skillDirectory, { recursive: true });
        yield* fs.makeDirectory(configDirectory, { recursive: true });
        yield* fs.writeFileString(path.join(skillDirectory, "SKILL.md"), "---\nname: yagni\n---\n");
        yield* fs.writeFileString(
          path.join(configDirectory, "skills.json"),
          JSON.stringify({ entries: [{ path: "~/.agents/skills" }] }),
        );
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: fakeHome }] });
        const listsHomeSkill = Effect.gen(function* () {
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshotForCwd!(configDirectory);
          return snapshot.skills.some((skill) => skill.name === "yagni");
        });

        h.controls.selected = { ...h.first, version: "1.5.29" };
        expect(yield* listsHomeSkill).toBe(false);
        h.controls.selected = { ...h.first, version: "1.5.30" };
        expect(yield* listsHomeSkill).toBe(true);
        // A replacement that reports no version is not the 1.5.30 the status still shows.
        h.controls.selected = { ...h.second, source: "override", version: null };
        expect(yield* listsHomeSkill).toBe(false);
        expect((yield* h.instance.snapshot.getSnapshot).version).toBe("1.5.30");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps package-managed, wrapped, read-only, and non-standard PATH agy installs manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-manual-home-" });
        const localBin = path.join(fakeHome, ".local", "bin");
        yield* fs.makeDirectory(localBin, { recursive: true });

        // 1. A wrapper script at ~/.local/bin/agy must stay manual-only.
        const wrapperPath = path.join(localBin, "agy");
        yield* fs.writeFileString(wrapperPath, '#!/bin/sh\nexec /opt/agy "$@"\n', { mode: 0o755 });
        const realWrapperPath = yield* fs.realPath(wrapperPath);

        // 2. A Homebrew Cellar binary symlinked from PATH must stay manual-only.
        const brewTarget = path.join(
          fakeHome,
          "opt",
          "homebrew",
          "Cellar",
          "agy",
          "1.5.11",
          "bin",
          "agy",
        );
        yield* fs.makeDirectory(path.dirname(brewTarget), { recursive: true });
        yield* fs.writeFileString(brewTarget, "\x7fELF-brew-agy", { mode: 0o755 });
        const brewLink = path.join(fakeHome, "brew-bin", "agy");
        yield* fs.makeDirectory(path.dirname(brewLink), { recursive: true });
        yield* fs.symlink(brewTarget, brewLink);
        const realBrewTarget = yield* fs.realPath(brewTarget);

        // 3. A native binary outside ~/.local/bin must stay manual-only.
        const customDirBinary = path.join(fakeHome, "custom-bin", "agy");
        yield* fs.makeDirectory(path.dirname(customDirBinary), { recursive: true });
        yield* fs.writeFileString(customDirBinary, "\x7fELF-custom-agy", { mode: 0o755 });
        const realCustomBinary = yield* fs.realPath(customDirBinary);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...noManagedRuntime,
            version: "1.5.18",
          },
        });

        for (const [candidate, expectedInstallPath] of [
          [wrapperPath, realWrapperPath],
          [brewLink, realBrewTarget],
          [customDirBinary, realCustomBinary],
        ] as const) {
          h.controls.selected = {
            executablePath: candidate,
            source: "path",
            version: "1.5.11",
            managedVersionDirectory: null,
          };
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.setup?.canInstall).toBe(false);
          expect(snapshot.versionAdvisory).toMatchObject({
            status: "behind_latest",
            currentVersion: "1.5.11",
            latestVersion: "1.5.18",
            canUpdate: false,
            updateCommand: null,
          });
          expect(snapshot.versionAdvisory?.message).toContain(expectedInstallPath);
          const maintenance = yield* h.instance.snapshot.resolveMaintenance();
          expect(maintenance.update).toBeNull();
          expect(maintenance.managedUpdate).toBeUndefined();
          expect(maintenance.installPath).toBe(expectedInstallPath);
        }

        // 4. A read-only ~/.local/bin/agy native binary must stay manual-only.
        yield* fs.writeFileString(wrapperPath, "\x7fELF-readonly-agy", { mode: 0o555 });
        yield* fs.chmod(wrapperPath, 0o555);
        h.controls.selected = {
          executablePath: wrapperPath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          canUpdate: false,
          updateCommand: null,
        });
        expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        yield* fs.chmod(wrapperPath, 0o755);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "disables managed install and automatic updates when a custom binaryPath is configured",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { binaryPath: "/custom/agy" },
          installState: outdatedManagedRuntime,
        });
        yield* h.instance.snapshot.refresh;
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toBeUndefined();
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        expect(maintenance.managedUpdate).toBeUndefined();
      }),
  );

  for (const finished of [
    { phase: "succeeded", message: null },
    { phase: "failed", message: "The download failed its checksum check." },
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `updates the managed runtime through its installer and reports each phase: ${finished.phase}`,
      () =>
        Effect.gen(function* () {
          const step = (
            phase: ProviderInstallState["phase"],
            message: string | null,
            downloadedBytes = 0,
          ) => ({
            ...outdatedManagedRuntime,
            operationId: "install-1",
            phase,
            message,
            downloadedBytes,
          });
          const h = yield* makeHarness({
            installState: outdatedManagedRuntime,
            installSteps: [
              step("downloading", "Downloading.", 1),
              step("downloading", "Downloading.", 2),
              step("verifying", "Checking."),
              step(finished.phase, finished.message),
            ],
          });
          const update = (yield* h.instance.snapshot.resolveMaintenance()).managedUpdate;
          if (!update) return yield* Effect.die("The managed runtime has no update action.");
          const progress: Array<string> = [];
          const exit = yield* update
            .run((message) => Effect.sync(() => void progress.push(message)))
            .pipe(Effect.exit);
          expect(progress).toEqual(["Downloading.", "Checking."]);
          expect(Exit.isSuccess(exit)).toBe(finished.phase === "succeeded");
          if (Exit.isFailure(exit)) {
            expect(Cause.squash(exit.cause)).toMatchObject({ message: finished.message });
          }
        }),
    );
  }

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "shows a missing Node.js runtime on the provider instead of asking for the API key",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          environment: [{ name: "PATH", value: "/nonexistent-t3-node-free-bin" }],
        });
        yield* h.instance.snapshot.refresh;
        const error = yield* h
          .refresh()
          .pipe(Effect.provideService(HostProcess.IsExecutable, true), Effect.flip);
        expect(error.detail).toContain("requires Node.js");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.message).toContain("requires Node.js");
        expect(snapshot.status).toBe("error");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        h.controls.selected = yield* h.makeExecutable("runtime unknown details", {
          newSessionErrorData: { details: `Token refresh failed for ${secret}` },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(generic);
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provideService(
            AntigravityInstallation.AntigravityInstallation,
            makeTestInstallation(config.stateDir),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "discovers thinking levels when the default model has no effort selector",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL", value: "1" },
          ],
        });
        yield* h.refresh();

        const { models } = yield* h.instance.snapshot.getSnapshot;
        expect(models.find((model) => model.slug === "gemini-test-low")).toMatchObject({
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: { optionDescriptors: [] },
        });
        expect(models.find((model) => model.slug === "gemini-test-high")).toMatchObject({
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                currentValue: "medium",
                options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
            ],
          },
        });
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shows and requests the listed family of a runtime 1.3 manifest default for the default alias",
    () =>
      Effect.gen(function* () {
        // The mock agent starts on `gemini-test-low` and also lists `gemini-test-high`.
        const h = yield* makeHarness({ defaultChatModel: "gemini-test-high-high" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(
          snapshot.models
            .filter((model) => model.isDefault || model.aliases !== undefined)
            .map((model) => [model.slug, model.aliases]),
        ).toEqual([["gemini-test-high", [ANTIGRAVITY_DEFAULT_MODEL]]]);

        const threadId = ThreadId.make("thread-antigravity-default-alias");
        const modelSelection = {
          instanceId: h.instance.instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-default-" }),
        });
        const refreshRequestCount = (yield* h.readRequests).length;
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-default-alias"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        const requests = yield* h.readRequests;
        const modelRequests = (from: number, to?: number) =>
          requests
            .slice(from, to)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model",
            )
            .map((request) => request.params?.value);
        // The refresh probe returns to the model the agent started on.
        expect(modelRequests(0, refreshRequestCount)).toEqual([
          "gemini-test-high",
          "gemini-test-low",
        ]);
        expect(modelRequests(refreshRequestCount)).toEqual(["gemini-test-high"]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-thought-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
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
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "t3-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  it.effect(
    "isolates continuation identity, status cache scope, and cached snapshot reconciliation between direct and relay modes",
    () =>
      Effect.gen(function* () {
        const direct = yield* makeHarness({ config: { relayMode: "off" } });
        const relay = yield* makeHarness({
          config: {
            relayMode: "mixed",
            relayPlannerSource: "official",
            relayPlannerModel: "gemini-4-neon",
            relayExecutorSource: "external",
            relayExecutorModel: "claude-sonnet-5-5-high",
            relayExecutorBaseUrl: "https://models.example/v1",
            relayExecutorWireApi: "responses",
          },
        });

        expect(direct.instance.statusCacheScope).toBeUndefined();
        expect(relay.instance.statusCacheScope).toBe("relay");
        expect(direct.instance.continuationIdentity.continuationKey).not.toBe(
          relay.instance.continuationIdentity.continuationKey,
        );
        expect(relay.instance.continuationIdentity.continuationKey).toMatch(/:relay$/);

        const baseSnapshot = yield* direct.instance.snapshot.getSnapshot;
        const legacyRelaySnapshot = {
          ...baseSnapshot,
          status: "ready" as const,
          installed: true,
          auth: {
            status: "authenticated" as const,
            type: "oauth-personal",
            label: "Google account",
          },
          models: [
            {
              slug: "t3-agy-relay-0123456789abcdef0123-planner",
              name: "Orchestrator (old-model)",
              isCustom: false,
              isDefault: true,
              aliases: [ANTIGRAVITY_DEFAULT_MODEL],
              capabilities: null,
            },
            {
              slug: "t3-agy-relay-0123456789abcdef0123-executor",
              name: "Orchestrator executor (old-exec)",
              isCustom: false,
              capabilities: null,
            },
          ],
        };
        expect(direct.instance.reconcileCachedSnapshot?.(legacyRelaySnapshot)).toBeUndefined();

        const reconciledRelay = relay.instance.reconcileCachedSnapshot?.(legacyRelaySnapshot);
        expect(
          reconciledRelay?.models.map((model) => ({ slug: model.slug, name: model.name })),
        ).toEqual([
          { slug: "t3-agy-relay-planner", name: "Orchestrator (gemini-4-neon)" },
          { slug: "t3-agy-relay-executor", name: "Orchestrator executor (claude-sonnet-5-5-high)" },
        ]);
        expect(reconciledRelay?.models[0]?.isDefault).toBe(true);
        expect(reconciledRelay?.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);

        const directModelsSnapshot = {
          ...legacyRelaySnapshot,
          models: [
            { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          ],
        };
        expect(relay.instance.reconcileCachedSnapshot?.(directModelsSnapshot)).toBeUndefined();
      }),
  );

  it.effect(
    "reads relay-scoped status cache instead of direct-mode cache when relay mode is enabled",
    () =>
      Effect.gen(function* () {
        const makeCached = (
          instanceId: ProviderInstanceId,
          commandName: string,
        ): ServerProvider => ({
          instanceId,
          driver: ProviderDriverKind.make("antigravity"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "oauth-personal" },
          checkedAt: "2026-11-30T00:00:00.000Z",
          version: "1.5.20",
          models: [],
          slashCommands: [{ name: commandName }],
          skills: [],
        });

        const relayConfig = {
          relayMode: "external-only" as const,
          relayPlannerSource: "external" as const,
          relayPlannerModel: "planner-model",
          relayPlannerBaseUrl: "https://models.example/v1",
          relayPlannerWireApi: "chat" as const,
          relayExecutorSource: "external" as const,
          relayExecutorModel: "executor-model",
          relayExecutorBaseUrl: "https://models.example/v1",
          relayExecutorWireApi: "responses" as const,
        };

        const relayWithoutRelayCache = yield* makeHarness({
          config: relayConfig,
          statusCache: (instanceId) => makeCached(instanceId, "direct-only"),
        });
        expect(yield* relayWithoutRelayCache.instance.snapshot.refresh).toMatchObject({
          slashCommands: [],
        });

        const relayWithBothCaches = yield* makeHarness({
          config: relayConfig,
          statusCache: (instanceId) => makeCached(instanceId, "direct-only"),
          relayStatusCache: (instanceId) => makeCached(instanceId, "relay-only"),
        });
        expect(yield* relayWithBothCaches.instance.snapshot.refresh).toMatchObject({
          slashCommands: [{ name: "relay-only" }],
        });

        const directWithBothCaches = yield* makeHarness({
          config: { relayMode: "off" },
          statusCache: (instanceId) => makeCached(instanceId, "direct-only"),
          relayStatusCache: (instanceId) => makeCached(instanceId, "relay-only"),
        });
        expect(yield* directWithBothCaches.instance.snapshot.refresh).toMatchObject({
          slashCommands: [{ name: "direct-only" }],
        });
      }),
  );

  const relaySelectionTestConfig: Partial<AntigravitySettings> = {
    relayMode: "external-only",
    relayPlannerSource: "external",
    relayPlannerModel: "planner-model",
    relayPlannerBaseUrl: "https://planner.example/v1",
    relayPlannerWireApi: "chat",
    relayExecutorSource: "external",
    relayExecutorModel: "executor-model",
    relayExecutorBaseUrl: "https://executor.example/v1",
    relayExecutorWireApi: "chat",
  };

  it.effect.skipIf(windowsHost)(
    "selects the managed runtime for relay probe, spawn, and maintenance instead of PATH agy",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: relaySelectionTestConfig,
          installState: outdatedManagedRuntime,
        });
        h.controls.selected = yield* h.makeExecutable("1.5.17", { agentVersion: "1.5.17" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.installed).toBe(true);
        expect(snapshot.setup?.canInstall).toBe(true);
        expect(snapshot.versionAdvisory?.status).toBe("behind_latest");
        expect(snapshot.versionAdvisory?.updateCommand).not.toBe("agy update");
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeDefined();
        expect(maintenance.update).toBeNull();
        expect(h.resolveSelections.length).toBeGreaterThan(0);
        expect(h.resolveSelections.every((value) => value === "managed-only")).toBe(true);
        expect(h.acquireSelections.length).toBeGreaterThan(0);
        expect(h.acquireSelections.every((value) => value === "managed-only")).toBe(true);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "reports missing managed runtime with managed install offered when only PATH agy exists in relay",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: relaySelectionTestConfig,
          installState: { ...noManagedRuntime, version: "1.5.18" },
        });
        h.controls.selected = {
          executablePath: h.path.join(h.profileDirectory, "path-only-agagy"),
          source: "path",
          version: "1.5.18",
          managedVersionDirectory: null,
        };
        const snapshot = yield* h.instance.snapshot.refresh;
        expect(snapshot.installed).toBe(false);
        expect(snapshot.setup?.canInstall).toBe(true);
        expect(snapshot.message).toMatch(/not installed/);
        const refreshError = yield* h.refresh().pipe(Effect.flip);
        expect(refreshError.detail).toMatch(/not installed/);
        expect(h.acquireSelections.length).toBeGreaterThan(0);
        expect(h.acquireSelections.every((value) => value === "managed-only")).toBe(true);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(0);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "rejects a custom binaryPath under relay as a configure error before resolving or spawning",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { ...relaySelectionTestConfig, binaryPath: "/custom/bin/agy" },
          installState: outdatedManagedRuntime,
        });
        const snapshot = yield* h.instance.snapshot.refresh;
        expect(snapshot.status).toBe("error");
        expect(snapshot.installed).toBe(true);
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.message).toContain("custom executable path");
        expect(h.resolveSelections).toEqual([]);
        const refreshError = yield* h.refresh().pipe(Effect.flip);
        expect(refreshError.detail).toContain("Clear the binary path");
        expect(h.acquisitions).toEqual([]);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(0);
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        expect(maintenance.managedUpdate).toBeUndefined();
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps a disabled relay instance on managed maintenance without calling installation.resolve",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          enabled: false,
          config: relaySelectionTestConfig,
          installState: outdatedManagedRuntime,
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeDefined();
        expect(maintenance.update).toBeNull();
        expect(h.resolveSelections).toEqual([]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "preserves relay routing and uses only the relay instance's OAuth profile for text",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const baseSettings = yield* host.settings.get;
        const settingsWithLocalHosts = {
          ...baseSettings,
          magpieGlmQuota: {
            url: "http://192.168.100.100:3425",
            provider: "cpa",
            enabled: true,
            user: "dev",
            kind: "plan" as const,
            modelAliases: ["glm-5"],
            gpt: {
              enabled: true,
              user: "dev",
              modelAliases: ["gpt-5"],
              routeOrigin: "http://192.168.100.100:3426",
            },
            gatewayKey: "gw-key",
            revision: "1",
          },
          mcpServers: {
            "lan-mcp": {
              enabled: true,
              transport: { type: "http" as const, url: "http://10.0.0.25:9000/mcp", headers: [] },
            },
            "mdns-mcp": {
              enabled: true,
              transport: {
                type: "http" as const,
                url: "https://tools.local:8443/mcp",
                headers: [],
              },
            },
            "disabled-lan-mcp": {
              enabled: false,
              transport: { type: "http" as const, url: "http://10.0.0.99:9000/mcp", headers: [] },
            },
            "google-mcp": {
              enabled: true,
              transport: {
                type: "http" as const,
                url: "https://mcp.googleapis.com/mcp",
                headers: [],
              },
            },
            "public-mcp": {
              enabled: true,
              transport: {
                type: "http" as const,
                url: "https://public-mcp.example.com/mcp",
                headers: [],
              },
            },
          },
        };
        const settingsRef = yield* SubscriptionRef.make(settingsWithLocalHosts);
        const h = yield* makeHarness({
          config: {
            relayMode: "external-only",
            relayPlannerSource: "external",
            relayPlannerModel: "planner-model",
            relayPlannerBaseUrl: "https://192.168.100.50:8443/v1",
            relayPlannerWireApi: "chat",
            relayExecutorSource: "external",
            relayExecutorModel: "executor-model",
            relayExecutorBaseUrl: "https://models.example/v1",
            relayExecutorWireApi: "responses",
          },
          environment: [
            { name: "NO_PROXY", value: "172.16.0.5:4000,*.googleapis.com" },
            { name: "T3_ACP_SESSION_ID", value: "047c42f6-607b-44db-bfbe-f83b67e9e8b1" },
            { name: "T3_ACP_PROMPT_RESPONSE_TEXT", value: '{"title":"Fixture title"}' },
          ],
        }).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            settings: {
              ...host.settings,
              get: SubscriptionRef.get(settingsRef),
              changes: SubscriptionRef.changes(settingsRef),
            },
          }),
        );

        const direct = yield* h.writeCliToken(h.profileDirectory);
        yield* h.refresh();
        const title = h.instance.textGeneration.generateThreadTitle({
          cwd: h.profileDirectory,
          message: "Name this thread",
          modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
        });
        expect((yield* h.instance.snapshot.getSnapshot).supportsTextGeneration).toBe(false);
        expect((yield* title.pipe(Effect.flip)).detail).toContain("file-backed OAuth");
        const agentLaunch = h.launches.find((launch) => launch.agent);
        if (!agentLaunch?.profileDirectory) return yield* Effect.die("Missing relay profile.");
        expect(agentLaunch.profileDirectory).not.toBe(h.profileDirectory);
        const noProxy = agentLaunch?.environment.NO_PROXY ?? "";
        const entries = noProxy.split(",");
        expect(entries).toEqual(
          expect.arrayContaining([
            "localhost",
            "127.0.0.1",
            "::1",
            "172.16.0.5:4000",
            "192.168.100.50:8443",
            "192.168.100.100:3425",
            "192.168.100.100:3426",
            "10.0.0.25:9000",
            "tools.local:8443",
          ]),
        );
        expect(agentLaunch?.environment.no_proxy).toBe(noProxy);
        expect(agentLaunch?.environment.no_grpc_proxy).toBe(noProxy);
        expect(noProxy).not.toContain("10.0.0.99:9000");
        expect(noProxy).not.toContain("googleapis.com");
        expect(noProxy).not.toContain("public-mcp.example.com");
        expect(noProxy).not.toContain("models.example");
        const relay = yield* h.writeCliToken(agentLaunch.profileDirectory);
        expect((yield* h.instance.snapshot.refresh).supportsTextGeneration).toBe(true);
        expect(yield* title).toEqual({ title: "Fixture title" });
        const textLaunch = h.launches.at(-1);
        expect(textLaunch?.shadow?.token).toBeDefined();
        expect(textLaunch?.args.slice(4)).toEqual(agentLaunch.args.slice(4));
        expect(textLaunch?.environment.HTTPS_PROXY).toBe(agentLaunch.environment.HTTPS_PROXY);
        expect(textLaunch?.environment.NO_PROXY).toBe(noProxy);
        expect(yield* h.fs.readFileString(direct.tokenPath)).toBe(direct.original);
        expect(yield* h.fs.readFileString(relay.tokenPath)).toBe(relay.original);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "warms models in the background only once local Antigravity credentials exist",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const setupWorkspaceRemoved = yield* Deferred.make<void>();
        const observedFs = FileSystem.makeNoop({
          ...baseFs,
          makeTempDirectoryScoped: (opts) =>
            Effect.addFinalizer(() =>
              opts?.prefix === "t3-antigravity-setup-"
                ? Deferred.succeed(setupWorkspaceRemoved, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ).pipe(Effect.andThen(baseFs.makeTempDirectoryScoped(opts))),
        });
        const h = yield* makeHarness().pipe(
          Effect.provideService(FileSystem.FileSystem, observedFs),
        );
        const warmUp = h.instance.warmUpModels;
        if (!warmUp) return yield* Effect.die("Antigravity does not expose model warmup.");

        expect((yield* h.instance.snapshot.refresh).installed).toBe(true);

        yield* warmUp();
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(0);

        const readyPull = yield* Stream.toPull(
          h.instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.status === "ready" &&
                snapshot.models.length > 0 &&
                snapshot.slashCommands.length > 0,
            ),
          ),
        );
        const acpDir = h.path.join(h.profileDirectory, "antigravity-acp");
        yield* h.fs.makeDirectory(acpDir, { recursive: true });
        yield* h.fs.writeFileString(
          h.path.join(acpDir, "antigravity-oauth-token"),
          '{"token":{"access_token":"fixture"}}',
        );

        yield* warmUp();
        const [ready] = yield* readyPull;
        yield* Deferred.await(setupWorkspaceRemoved);
        expect(ready?.status).toBe("ready");
        expect(ready?.auth.status).toBe("authenticated");
        expect(ready?.modelsPending).toBeUndefined();
        expect(ready?.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);
        yield* h.assertClosed;
      }),
  );

  it.effect(
    "validates connected T3 agent relay executors during probe against live ServerSettings",
    () =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const claudeId = ProviderInstanceId.make("claude_relay_probe_test");
        const h = yield* makeHarness({
          config: {
            relayMode: "external-only",
            relayPlannerSource: "external",
            relayPlannerModel: "planner-model",
            relayPlannerBaseUrl: "https://planner.example/v1",
            relayPlannerWireApi: "chat",
            relayExecutorSource: "provider",
            relayExecutorInstanceId: claudeId,
            relayExecutorModel: "claude-sonnet-4-6",
          },
        });

        const before = yield* h.instance.snapshot.refresh;
        expect(before.status).toBe("error");
        expect(before.message).toContain(claudeId);

        yield* settingsService.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              {
                name: "CLAUDE_CONFIG_DIR",
                value: h.path.join(h.profileDirectory, "claude-config"),
                sensitive: false,
              },
              {
                name: "ANTHROPIC_BASE_URL",
                value: "https://claude-proxy.example/anthropic",
                sensitive: false,
              },
              { name: "ANTHROPIC_API_KEY", value: "sk-ant-test", sensitive: true },
            ],
          },
        });

        const after = yield* h.instance.snapshot.refresh;
        expect(after.installed).toBe(true);
        expect(after.status).toBe("warning");
        expect(after.message).not.toContain(claudeId);

        yield* settingsService.updateProviderInstance({
          operation: "remove",
          instanceId: claudeId,
        });
      }),
  );

  const usageLimitsMatching = Effect.fn("usageLimitsMatching")(function* (
    h: {
      readonly instance: {
        readonly snapshot: {
          readonly getSnapshot: Effect.Effect<ServerProvider>;
          readonly streamChanges: Stream.Stream<ServerProvider>;
        };
      };
    },
    matches: (limits: NonNullable<ServerProvider["usageLimits"]>) => boolean = () => true,
  ) {
    const published = (snapshot: ServerProvider) =>
      snapshot.usageLimits !== undefined && matches(snapshot.usageLimits);
    // Subscribe before reading so a publish between the two is not missed.
    const pull = yield* Stream.toPull(
      h.instance.snapshot.streamChanges.pipe(Stream.filter(published)),
    );
    const current = yield* h.instance.snapshot.getSnapshot;
    if (published(current)) return current;
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity did not publish usage limits.");
    return next;
  });

  it.effect.skipIf(windowsHost)("does not run agy usage when usage access is denied", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.needsUsageAccess).toBe(true);
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args.includes("usage"))).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("keeps API-key limits unsupported without asking for access", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        config: { authMethod: "gemini-api-key", apiKey: "test-key" },
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.unavailable?.reason).toBe("unsupported");
      expect(snapshot.usageLimits?.needsUsageAccess).toBeUndefined();
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args.includes("usage"))).toEqual([]);
      yield* h.assertClosed;
    }),
  );
  it.effect.skipIf(windowsHost)("stops reading usage as soon as usage access is denied", () =>
    Effect.gen(function* () {
      let allowed = true;
      let quotaReads = 0;
      const usageHttpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.url.endsWith("/userinfo")) {
            return HttpClientResponse.fromWeb(request, Response.json({ id: "google-user-1" }));
          }
          if (request.url.endsWith(":retrieveUserQuotaSummary")) {
            quotaReads += 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                groups: [
                  {
                    displayName: "Gemini Models",
                    buckets: [
                      {
                        bucketId: "gemini-weekly",
                        window: "weekly",
                        remainingFraction: 0.5,
                      },
                    ],
                  },
                ],
              }),
            );
          }
          return HttpClientResponse.fromWeb(request, Response.json({}));
        }),
      );
      const h = yield* makeHarness({
        usageAccess: Effect.sync(() => allowed),
        signedIn: true,
        usageVersion: "1.5.22",
      }).pipe(Effect.provideService(HttpClient.HttpClient, usageHttpClient));
      const before = yield* usageLimitsMatching(h);
      expect(before.usageLimits?.windows.map((window) => window.id)).toEqual(["gemini-weekly"]);
      expect(before.auth.email).toBe("person@example.com");
      const readsBeforeDeny = quotaReads;
      expect(readsBeforeDeny).toBeGreaterThan(0);

      allowed = false;
      // A failed health check cannot publish limits, so it must not be what clears them.
      h.controls.failResolution = true;
      // What the registry runs when the permission changes; the clock stays inside the throttle.
      yield* h.instance.snapshot.refreshUsage!({ fresh: true });
      const after = yield* usageLimitsMatching(h, (limits) => limits.needsUsageAccess === true);
      expect(after.usageLimits?.windows).toEqual([]);
      expect(after.auth.email).toBeUndefined();
      expect(quotaReads).toBe(readsBeforeDeny);
      expect(h.launches.filter((launch) => launch.args.includes("usage"))).toEqual([]);
      yield* h.assertClosed;
    }),
  );
});
