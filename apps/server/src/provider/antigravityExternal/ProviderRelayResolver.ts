import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
  type ServerSettings,
  type ServerSettingsError,
  type TextGeneratorConfig,
} from "@t3tools/contracts/settings";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  type AntigravityCredentialError,
  makeAntigravityOAuthCredentialLoader,
  validateAntigravityOAuthCredentials,
} from "../antigravityCredentials.ts";
import type { AntigravityKeyringError } from "../antigravityKeyring.ts";
import { antigravityUserAgent } from "../antigravityUsageLimits.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeCatalogModel } from "../ClaudeModelCatalog.ts";
import { mergeClaudeProcessEnvironment } from "../Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "../Drivers/ClaudeSkills.ts";
import { resolveCodexHomeLayout } from "../Drivers/CodexHomeLayout.ts";
import { codexLaunchArgModelProvider, parseCodexConfigToml } from "./codexConfigToml.ts";
import { type RelayTarget, validateRelayEndpoint } from "./RelayConfig.ts";

export class ProviderRelayResolutionError extends Schema.TaggedError<
  ProviderRelayResolutionError,
  { readonly brand: unique symbol }
>()("ProviderRelayResolutionError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type ResolvedProviderBackend =
  | {
      readonly kind: "openai";
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly wireApi: "chat" | "responses";
      readonly model: string;
      readonly effort?: string;
      readonly extraHeaders?: Readonly<Record<string, string>>;
      readonly forbiddenMarkers: ReadonlyArray<string>;
    }
  | {
      readonly kind: "codexChatGpt";
      readonly baseUrl: string;
      readonly accessToken: string;
      readonly accountId?: string;
      readonly model: string;
      readonly effort?: string;
      readonly forbiddenMarkers: ReadonlyArray<string>;
    }
  | {
      readonly kind: "anthropic";
      readonly baseUrl: string;
      readonly apiKey?: string;
      readonly authToken?: string;
      readonly model: string;
      readonly effort?: string;
      readonly forbiddenMarkers: ReadonlyArray<string>;
    }
  | {
      readonly kind: "geminiApi";
      readonly apiKey: string;
      readonly model: string;
      readonly effort?: string;
      readonly forbiddenMarkers: ReadonlyArray<string>;
    }
  | {
      readonly kind: "cloudCode";
      readonly origin: string;
      readonly accessToken: string;
      readonly project?: string;
      readonly model: string;
      readonly effort?: string;
      readonly userAgent: string;
      readonly forbiddenMarkers: ReadonlyArray<string>;
    };

export interface ProviderRelayResolverDeps {
  readonly ownerInstanceId: ProviderInstanceId;
  readonly relayMode: "external-only" | "mixed";
  readonly stateDir: string;
  readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly digest: Digest.Digest["Service"];
  readonly httpClient: HttpClient.HttpClient;
  readonly secretResolver?: SecretResolver.SecretResolver["Service"] | undefined;
  readonly readManagedCodexToken?:
    | ((instanceId: ProviderInstanceId) => Effect.Effect<string, { readonly detail: string }>)
    | undefined;
  readonly readAntigravityKeyringSecret?:
    | Effect.Effect<string | undefined, AntigravityKeyringError>
    | undefined;
}

type ResolutionMode = "validate" | "resolve";

type ResolutionOutcome =
  | { readonly kind: "validated" }
  | { readonly kind: "resolved"; readonly backend: ResolvedProviderBackend };

const VALIDATED: ResolutionOutcome = { kind: "validated" };

const DAILY_CLOUD_CODE_ORIGIN = "https://daily-cloudcode-pa.googleapis.com";
const PROD_CLOUD_CODE_ORIGIN = "https://cloudcode-pa.googleapis.com";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const CODEX_CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex";
const XAI_BASE_URL = "https://api.x.ai/v1";

const DEFAULT_IMPLICIT_DRIVERS = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("grok"),
] as const;

const CodexAuthFile = Schema.Struct({
  OPENAI_API_KEY: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tokens: Schema.optionalKey(
    Schema.Struct({
      access_token: Schema.optionalKey(Schema.String),
      account_id: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeCodexAuthFile = Schema.decodeUnknownOption(Schema.fromJsonString(CodexAuthFile));

const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function endpointMarkers(baseUrl: string): ReadonlyArray<string> {
  try {
    const url = new URL(baseUrl);
    return [url.origin, ...(isLoopbackHost(url.hostname) ? [] : [url.hostname])];
  } catch {
    return [];
  }
}

function resolveClaudeApiModelId(slug: string): string {
  const stripped = slug.replace(/\[[^\]]+\]$/, "").trim();
  const entry = resolveClaudeCatalogModel(BUNDLED_CLAUDE_MODEL_CATALOG, stripped);
  return entry?.apiModel ?? entry?.model.slug ?? stripped;
}

function fail(detail: string, cause?: unknown) {
  return Effect.fail(new ProviderRelayResolutionError({ detail, ...(cause ? { cause } : {}) }));
}

function mapAntigravityCredentialError(
  error: AntigravityCredentialError,
): ProviderRelayResolutionError {
  switch (error.reason) {
    case "missing":
      return new ProviderRelayResolutionError({
        detail: "Sign in to the selected Antigravity instance before using it as a relay executor.",
      });
    case "expired":
      return new ProviderRelayResolutionError({
        detail:
          "The selected Antigravity instance's Google sign-in has expired. Refresh models or start a turn on that instance to renew it.",
      });
    case "refreshFailed":
      return new ProviderRelayResolutionError({
        detail: "Could not refresh Google sign-in for the selected Antigravity relay executor.",
        cause: error,
      });
    case "readFailed":
      return new ProviderRelayResolutionError({
        detail: "Could not read sign-in credentials for the selected Antigravity instance.",
        cause: error,
      });
  }
}

function findConfiguredTarget(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
):
  | { readonly kind: "provider"; readonly entry: ProviderInstanceConfig }
  | { readonly kind: "textGenerator"; readonly config: TextGeneratorConfig }
  | undefined {
  const generator = settings.textGenerators[instanceId];
  if (generator !== undefined) {
    return { kind: "textGenerator", config: generator };
  }
  const configured = settings.providerInstances[instanceId];
  if (configured !== undefined) {
    return { kind: "provider", entry: configured };
  }
  for (const driver of DEFAULT_IMPLICIT_DRIVERS) {
    if (defaultInstanceIdForDriver(driver) === instanceId) {
      return { kind: "provider", entry: { driver } };
    }
  }
  return undefined;
}

function stripSecretRefKeys(
  env: NodeJS.ProcessEnv,
  secretRefNames: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  if (secretRefNames.size === 0) return env;
  const filtered: NodeJS.ProcessEnv = { ...env };
  for (const name of secretRefNames) {
    Reflect.deleteProperty(filtered, name);
  }
  return filtered;
}

export function makeProviderRelayResolver(deps: ProviderRelayResolverDeps) {
  const hostLayer = {
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, deps.fileSystem),
        Effect.provideService(Path.Path, deps.path),
        Effect.provideService(Digest.Digest, deps.digest),
        Effect.provideService(HttpClient.HttpClient, deps.httpClient),
        Effect.provideService(HostProcess.Environment, deps.hostEnvironment),
        Effect.provideService(HostProcess.HomeDirectory, deps.homeDirectory),
        Effect.provideService(HostProcess.Platform, deps.platform),
        Effect.provideService(HostProcess.Architecture, deps.architecture),
      ),
  };

  const antigravityOAuth = makeAntigravityOAuthCredentialLoader();

  const validateSecretValue = Effect.fn("ProviderRelayResolver.validateSecretValue")(function* (
    value: SettingsSecretValue | undefined,
  ): Effect.fn.Return<boolean, ProviderRelayResolutionError> {
    if (value === undefined) return false;
    if (typeof value === "string") {
      if (value === SECRET_REDACTED) {
        return yield* fail("A saved secret for the selected relay executor could not be read.");
      }
      return value.trim().length > 0;
    }
    return true;
  });

  const resolveSecretValue = Effect.fn("ProviderRelayResolver.resolveSecretValue")(function* (
    value: SettingsSecretValue | undefined,
  ): Effect.fn.Return<string, ProviderRelayResolutionError> {
    if (value === undefined) return "";
    if (typeof value === "string") {
      if (value === SECRET_REDACTED) {
        return yield* fail("A saved secret for the selected relay executor could not be read.");
      }
      return value.trim();
    }
    if (!deps.secretResolver) {
      return yield* fail("Secret provider is unavailable for the selected relay executor.");
    }
    const [resolved] = yield* deps.secretResolver.read([value]);
    const trimmed = resolved?.trim() ?? "";
    if (!trimmed) {
      return yield* fail("Could not read a required secret for the selected relay executor.");
    }
    return trimmed;
  });

  const validateEnvironment = Effect.fn("ProviderRelayResolver.validateEnvironment")(function* (
    variables: ProviderInstanceEnvironment | undefined,
  ): Effect.fn.Return<
    {
      readonly environment: ResolvedProviderInstanceEnvironment;
      readonly secretRefNames: ReadonlySet<string>;
    },
    ProviderRelayResolutionError
  > {
    if (!variables || variables.length === 0) {
      return { environment: [], secretRefNames: new Set() };
    }
    const environment: Array<ResolvedProviderInstanceEnvironment[number]> = [];
    const secretRefNames = new Set<string>();
    for (const variable of variables) {
      if (typeof variable.value === "string") {
        if (variable.value === SECRET_REDACTED) {
          return yield* fail(
            `Could not read ${variable.name} for the selected relay executor provider.`,
          );
        }
        environment.push({ ...variable, value: variable.value });
      } else {
        secretRefNames.add(variable.name);
      }
    }
    return { environment, secretRefNames };
  });

  const resolveEnvironment = Effect.fn("ProviderRelayResolver.resolveEnvironment")(function* (
    variables: ProviderInstanceEnvironment | undefined,
  ): Effect.fn.Return<ResolvedProviderInstanceEnvironment, ProviderRelayResolutionError> {
    if (!variables || variables.length === 0) return [];
    const references: Array<SecretReference> = [];
    for (const variable of variables) {
      if (isSecretReference(variable.value)) references.push(variable.value);
    }
    if (references.length === 0) {
      for (const variable of variables) {
        if (variable.value === SECRET_REDACTED) {
          return yield* fail(
            `Could not read ${variable.name} for the selected relay executor provider.`,
          );
        }
      }
      return variables.map((variable) => ({
        ...variable,
        value: variable.value as string,
      }));
    }
    if (!deps.secretResolver) {
      return yield* fail("Secret provider is unavailable for the selected relay executor.");
    }
    const values = yield* deps.secretResolver.read(references);
    let idx = 0;
    const out: Array<ResolvedProviderInstanceEnvironment[number]> = [];
    for (const variable of variables) {
      if (typeof variable.value === "string") {
        if (variable.value === SECRET_REDACTED) {
          return yield* fail(
            `Could not read ${variable.name} for the selected relay executor provider.`,
          );
        }
        out.push({ ...variable, value: variable.value });
        continue;
      }
      const secret = values[idx++]?.trim() ?? "";
      if (!secret) {
        return yield* fail(
          `Could not read ${variable.name} from the secret provider for the selected relay executor.`,
        );
      }
      out.push({ ...variable, value: secret, sensitive: true });
    }
    return out;
  });

  const prepareEnvironment = Effect.fn("ProviderRelayResolver.prepareEnvironment")(function* (
    variables: ProviderInstanceEnvironment | undefined,
    mode: ResolutionMode,
  ): Effect.fn.Return<
    {
      readonly environment: ResolvedProviderInstanceEnvironment;
      readonly secretRefNames: ReadonlySet<string>;
    },
    ProviderRelayResolutionError
  > {
    if (mode === "validate") {
      return yield* validateEnvironment(variables);
    }
    return {
      environment: yield* resolveEnvironment(variables),
      secretRefNames: new Set(),
    };
  });

  const resolveInternal = Effect.fn("ProviderRelayResolver.resolveInternal")(function* (
    target: Extract<RelayTarget, { source: "provider" }>,
    mode: ResolutionMode,
  ): Effect.fn.Return<ResolutionOutcome, ProviderRelayResolutionError> {
    if (target.instanceId === deps.ownerInstanceId) {
      return yield* fail("Choose a different T3 provider instance for the relay executor.");
    }
    const settings = yield* deps.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderRelayResolutionError({
            detail: "Could not read T3 settings for the relay executor.",
            cause,
          }),
      ),
    );
    const located = findConfiguredTarget(settings, target.instanceId);
    if (!located) {
      return yield* fail(
        `The selected relay executor provider '${target.instanceId}' no longer exists.`,
      );
    }

    if (located.kind === "textGenerator") {
      const generator = located.config;
      if (!generator.enabled) {
        return yield* fail("The selected relay executor model API is disabled.");
      }
      const baseUrl = validateRelayEndpoint(generator.baseUrl);
      if (!baseUrl) {
        return yield* fail(
          "The selected model API URL is not allowed for Orchestrator relay (use HTTPS, or HTTP on loopback).",
        );
      }
      if (mode === "validate") {
        yield* validateSecretValue(generator.apiKey);
        return VALIDATED;
      }
      const apiKey = yield* resolveSecretValue(generator.apiKey);
      const markers = endpointMarkers(baseUrl);
      if (generator.kind === "anthropic") {
        return {
          kind: "resolved",
          backend: {
            kind: "anthropic",
            baseUrl,
            ...(apiKey ? { apiKey } : {}),
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: markers,
          },
        };
      }
      return {
        kind: "resolved",
        backend: {
          kind: "openai",
          baseUrl,
          apiKey,
          wireApi: "chat",
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: markers,
        },
      };
    }

    const { entry } = located;
    if (!resolveProviderInstanceEnabled(entry)) {
      return yield* fail("The selected relay executor provider instance is disabled.");
    }

    if (entry.driver === "claudeAgent") {
      const claudeConfig = yield* decodeClaudeSettings(entry.config ?? {}).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderRelayResolutionError({
              detail: "The selected Claude provider configuration is invalid.",
              cause,
            }),
        ),
      );
      const { environment, secretRefNames } = yield* prepareEnvironment(entry.environment, mode);
      const processEnv = stripSecretRefKeys(
        yield* hostLayer.provide(
          mergeClaudeProcessEnvironment(claudeConfig, environment, deps.hostEnvironment),
        ),
        secretRefNames,
      );
      const settingsEnv = yield* hostLayer.provide(
        readClaudeSettingsEnv(claudeConfig, undefined, processEnv),
      );
      const rawBaseUrl =
        trimNonEmpty(settingsEnv.ANTHROPIC_BASE_URL) ?? trimNonEmpty(processEnv.ANTHROPIC_BASE_URL);
      const authToken =
        trimNonEmpty(settingsEnv.ANTHROPIC_AUTH_TOKEN) ??
        trimNonEmpty(processEnv.ANTHROPIC_AUTH_TOKEN);
      const apiKey =
        trimNonEmpty(settingsEnv.ANTHROPIC_API_KEY) ?? trimNonEmpty(processEnv.ANTHROPIC_API_KEY);
      const hasAuthToken = authToken !== undefined || secretRefNames.has("ANTHROPIC_AUTH_TOKEN");
      const hasApiKey = apiKey !== undefined || secretRefNames.has("ANTHROPIC_API_KEY");
      if (rawBaseUrl !== undefined) {
        const baseUrl = validateRelayEndpoint(rawBaseUrl);
        if (!baseUrl) {
          return yield* fail(
            "The selected Claude instance uses an unsupported ANTHROPIC_BASE_URL for Orchestrator relay (use HTTPS, or HTTP on loopback).",
          );
        }
        const host = new URL(baseUrl).hostname;
        if (!hasApiKey && !hasAuthToken && !isLoopbackHost(host)) {
          return yield* fail(
            "The selected Claude instance has a custom ANTHROPIC_BASE_URL without ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY.",
          );
        }
        if (mode === "validate") return VALIDATED;
        return {
          kind: "resolved",
          backend: {
            kind: "anthropic",
            baseUrl,
            ...(apiKey ? { apiKey } : {}),
            ...(authToken ? { authToken } : {}),
            model: resolveClaudeApiModelId(target.model),
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(baseUrl),
          },
        };
      }
      if (hasApiKey) {
        if (mode === "validate") return VALIDATED;
        return {
          kind: "resolved",
          backend: {
            kind: "anthropic",
            baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
            ...(apiKey ? { apiKey } : {}),
            model: resolveClaudeApiModelId(target.model),
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(ANTHROPIC_DEFAULT_BASE_URL),
          },
        };
      }
      return yield* fail(
        "The selected Claude instance uses CLI sign-in without an API key or custom API endpoint, so it cannot run as an Antigravity relay executor.",
      );
    }

    if (entry.driver === "codex") {
      const codexConfig = yield* decodeCodexSettings(entry.config ?? {}).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderRelayResolutionError({
              detail: "The selected Codex provider configuration is invalid.",
              cause,
            }),
        ),
      );
      if (codexConfig.setupMode === "managed") {
        if (mode === "validate") return VALIDATED;
        if (!deps.readManagedCodexToken) {
          return yield* fail("Managed Codex token access is unavailable in this environment.");
        }
        const accessToken = yield* deps
          .readManagedCodexToken(target.instanceId)
          .pipe(
            Effect.mapError(
              (cause) => new ProviderRelayResolutionError({ detail: cause.detail, cause }),
            ),
          );
        return {
          kind: "resolved",
          backend: {
            kind: "openai",
            baseUrl: OPENAI_DEFAULT_BASE_URL,
            apiKey: accessToken,
            wireApi: "responses",
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(OPENAI_DEFAULT_BASE_URL),
          },
        };
      }

      const { environment, secretRefNames } = yield* prepareEnvironment(entry.environment, mode);
      const processEnv = stripSecretRefKeys(
        yield* hostLayer.provide(
          mergeProviderInstanceEnvironment(environment, deps.hostEnvironment),
        ),
        secretRefNames,
      );
      const homeConfig =
        !codexConfig.homePath.trim() && processEnv.CODEX_HOME?.trim()
          ? { ...codexConfig, homePath: processEnv.CODEX_HOME }
          : codexConfig;
      const homeLayout = yield* hostLayer.provide(resolveCodexHomeLayout(homeConfig));
      const effectiveHome = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
      const configTomlText = yield* deps.fileSystem
        .readFileString(deps.path.join(effectiveHome, "config.toml"))
        .pipe(Effect.orElseSucceed(() => ""));
      const configToml = parseCodexConfigToml(configTomlText);
      const authText = yield* deps.fileSystem
        .readFileString(deps.path.join(effectiveHome, "auth.json"))
        .pipe(Effect.orElseSucceed(() => ""));
      const authFile = Option.getOrUndefined(decodeCodexAuthFile(authText));
      const providerId =
        codexLaunchArgModelProvider(codexConfig.launchArgs) ?? configToml.modelProvider;

      if (providerId && providerId !== "openai") {
        const provider = configToml.modelProviders[providerId];
        const baseUrl = validateRelayEndpoint(provider?.baseUrl);
        if (!provider || !baseUrl) {
          return yield* fail(
            `The selected Codex model_provider '${providerId}' does not have a valid HTTPS (or loopback HTTP) base_url.`,
          );
        }
        if (mode === "validate") return VALIDATED;
        const apiKey =
          trimNonEmpty(provider.experimentalBearerToken) ??
          (provider.envKey ? trimNonEmpty(processEnv[provider.envKey]) : undefined) ??
          trimNonEmpty(processEnv.OPENAI_API_KEY) ??
          trimNonEmpty(authFile?.OPENAI_API_KEY) ??
          "";
        return {
          kind: "resolved",
          backend: {
            kind: "openai",
            baseUrl,
            apiKey,
            wireApi: provider.wireApi === "chat" ? "chat" : "responses",
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            ...(provider.httpHeaders ? { extraHeaders: provider.httpHeaders } : {}),
            forbiddenMarkers: endpointMarkers(baseUrl),
          },
        };
      }

      const openAiKey =
        trimNonEmpty(processEnv.OPENAI_API_KEY) ?? trimNonEmpty(authFile?.OPENAI_API_KEY);
      if (openAiKey !== undefined || secretRefNames.has("OPENAI_API_KEY")) {
        const baseUrl = validateRelayEndpoint(
          trimNonEmpty(processEnv.OPENAI_BASE_URL) ??
            trimNonEmpty(configToml.openaiBaseUrl) ??
            OPENAI_DEFAULT_BASE_URL,
        );
        if (!baseUrl) {
          return yield* fail(
            "The selected Codex instance uses an unsupported OPENAI_BASE_URL for Orchestrator relay (use HTTPS, or HTTP on loopback).",
          );
        }
        if (mode === "validate") return VALIDATED;
        return {
          kind: "resolved",
          backend: {
            kind: "openai",
            baseUrl,
            apiKey: openAiKey ?? "",
            wireApi: "responses",
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(baseUrl),
          },
        };
      }

      const chatGptToken = trimNonEmpty(authFile?.tokens?.access_token);
      if (chatGptToken !== undefined) {
        if (mode === "validate") return VALIDATED;
        const accountId = trimNonEmpty(authFile?.tokens?.account_id);
        return {
          kind: "resolved",
          backend: {
            kind: "codexChatGpt",
            baseUrl: CODEX_CHATGPT_BASE_URL,
            accessToken: chatGptToken,
            ...(accountId ? { accountId } : {}),
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(CODEX_CHATGPT_BASE_URL),
          },
        };
      }

      return yield* fail(
        "The selected Codex instance has no usable API key, custom endpoint, or ChatGPT login token.",
      );
    }

    if (entry.driver === "antigravity") {
      const targetSettings = yield* decodeAntigravitySettings(entry.config ?? {}).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderRelayResolutionError({
              detail: "The selected Antigravity provider configuration is invalid.",
              cause,
            }),
        ),
      );
      if (targetSettings.relayMode !== undefined && targetSettings.relayMode !== "off") {
        return yield* fail(
          "Cannot chain Orchestrator relay to another relay-enabled Antigravity instance. Choose a direct Antigravity instance.",
        );
      }
      if (targetSettings.authMethod === "gemini-api-key") {
        if (mode === "validate") {
          if (!(yield* validateSecretValue(targetSettings.apiKey))) {
            return yield* fail(
              "The selected Antigravity instance needs a Gemini API key before it can run as a relay executor.",
            );
          }
          return VALIDATED;
        }
        const apiKey = yield* resolveSecretValue(targetSettings.apiKey);
        if (!apiKey) {
          return yield* fail(
            "The selected Antigravity instance needs a Gemini API key before it can run as a relay executor.",
          );
        }
        return {
          kind: "resolved",
          backend: {
            kind: "geminiApi",
            apiKey,
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: [],
          },
        };
      }
      if (
        targetSettings.authMethod !== "oauth-personal" &&
        targetSettings.authMethod !== "oauth-business"
      ) {
        return yield* fail(
          "Antigravity Agent Platform (Vertex AI) instances are not supported as relay executors. Choose a Google account or Gemini API key instance.",
        );
      }
      if (deps.relayMode === "external-only") {
        return yield* fail(
          "External-only relay cannot route execution to a Google account Antigravity instance. Switch Orchestrator relay to Google + external (advanced) or choose a non-Google provider.",
        );
      }
      const directories = yield* hostLayer
        .provide(resolveAntigravityInstanceDirectories(deps.stateDir, target.instanceId, false))
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRelayResolutionError({
                detail: "Could not resolve the selected Antigravity instance profile directory.",
                cause,
              }),
          ),
        );
      const credentialInput = {
        profileDirectory: directories.profile,
        authMethod: targetSettings.authMethod,
        platform: deps.platform,
        architecture: deps.architecture,
        ...(deps.readAntigravityKeyringSecret
          ? { readKeyringSecret: deps.readAntigravityKeyringSecret }
          : {}),
      };
      if (mode === "validate") {
        yield* hostLayer
          .provide(validateAntigravityOAuthCredentials(credentialInput))
          .pipe(Effect.mapError(mapAntigravityCredentialError));
        return VALIDATED;
      }
      const credential = yield* hostLayer
        .provide(antigravityOAuth.resolve(credentialInput))
        .pipe(Effect.mapError(mapAntigravityCredentialError));
      const origin =
        targetSettings.authMethod === "oauth-business"
          ? PROD_CLOUD_CODE_ORIGIN
          : DAILY_CLOUD_CODE_ORIGIN;
      const userAgent = antigravityUserAgent(deps.platform, deps.architecture);
      return {
        kind: "resolved",
        backend: {
          kind: "cloudCode",
          origin,
          accessToken: credential.accessToken,
          ...(credential.source === "tokenFile" && credential.projectId
            ? { project: credential.projectId }
            : {}),
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          userAgent,
          forbiddenMarkers: [],
        },
      };
    }

    if (entry.driver === "grok") {
      const { environment, secretRefNames } = yield* prepareEnvironment(entry.environment, mode);
      const processEnv = stripSecretRefKeys(
        yield* hostLayer.provide(
          mergeProviderInstanceEnvironment(environment, deps.hostEnvironment),
        ),
        secretRefNames,
      );
      const apiKey = trimNonEmpty(processEnv.XAI_API_KEY);
      if (!apiKey && !secretRefNames.has("XAI_API_KEY")) {
        return yield* fail(
          "The selected Grok instance needs XAI_API_KEY before it can run as an Antigravity relay executor.",
        );
      }
      if (mode === "validate") return VALIDATED;
      return {
        kind: "resolved",
        backend: {
          kind: "openai",
          baseUrl: XAI_BASE_URL,
          apiKey: apiKey ?? "",
          wireApi: "chat",
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(XAI_BASE_URL),
        },
      };
    }

    return yield* fail(
      `The selected provider '${entry.driver}' runs through its own CLI session and cannot serve as an Antigravity relay executor.`,
    );
  });

  return {
    validate: (target: Extract<RelayTarget, { source: "provider" }>) =>
      resolveInternal(target, "validate").pipe(
        Effect.as<string | null>(null),
        Effect.catch((error) => Effect.succeed<string | null>(error.detail)),
      ),
    resolve: (target: Extract<RelayTarget, { source: "provider" }>) =>
      resolveInternal(target, "resolve").pipe(
        Effect.flatMap((outcome) =>
          outcome.kind === "resolved"
            ? Effect.succeed(outcome.backend)
            : fail("Could not resolve the selected relay executor."),
        ),
      ),
  };
}
