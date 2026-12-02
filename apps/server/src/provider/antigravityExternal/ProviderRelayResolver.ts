import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  defaultInstanceIdForDriver,
  isSecretReference,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
  resolveProviderInstanceEnabled,
  type SecretReference,
  type ServerSettings,
  type ServerSettingsError,
  type SettingsSecretValue,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import { antigravityUserAgent } from "../antigravityUsageLimits.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeCatalogModel } from "../ClaudeModelCatalog.ts";
import { mergeClaudeProcessEnvironment } from "../Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "../Drivers/ClaudeSkills.ts";
import { resolveCodexHomeLayout } from "../Drivers/CodexHomeLayout.ts";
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
}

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

const AntigravityTokenFile = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_secret: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  project_id: Schema.optional(Schema.String),
});
const AntigravityCliTokenFile = Schema.Struct({
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    expiry: Schema.optional(Schema.String),
  }),
});
const GoogleTokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number.check(Schema.isGreaterThan(0)),
});
const decodeAntigravityTokenFile = Schema.decodeEffect(Schema.fromJsonString(AntigravityTokenFile));
const decodeAntigravityCliTokenFile = Schema.decodeEffect(
  Schema.fromJsonString(AntigravityCliTokenFile),
);
const decodeGoogleTokenResponse = Schema.decodeUnknownEffect(GoogleTokenResponse);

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

export interface ParsedCodexConfigToml {
  readonly modelProvider?: string;
  readonly openaiBaseUrl?: string;
  readonly modelProviders: Readonly<
    Record<
      string,
      {
        readonly baseUrl?: string;
        readonly wireApi?: string;
        readonly envKey?: string;
        readonly experimentalBearerToken?: string;
        readonly httpHeaders?: Readonly<Record<string, string>>;
      }
    >
  >;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  return undefined;
}

function parseTomlKeySegment(segment: string): string {
  return parseTomlStringValue(segment) ?? segment.trim();
}

function splitTomlPath(raw: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ".") {
      if (current.trim()) parts.push(parseTomlKeySegment(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(parseTomlKeySegment(current));
  return parts;
}

function parseInlineStringTable(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const entries: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      entries.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current);
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const key = parseTomlKeySegment(entry.slice(0, eq));
    const val = parseTomlStringValue(entry.slice(eq + 1));
    if (key && val !== undefined) out[key] = val;
  }
  return out;
}

/** Parses the subset of Codex `config.toml` needed to route custom `model_providers`. */
export function parseCodexConfigToml(text: string): ParsedCodexConfigToml {
  let modelProvider: string | undefined;
  let openaiBaseUrl: string | undefined;
  const modelProviders: Record<
    string,
    {
      baseUrl?: string;
      wireApi?: string;
      envKey?: string;
      experimentalBearerToken?: string;
      httpHeaders?: Record<string, string>;
    }
  > = {};
  let section: ReadonlyArray<string> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
      section = splitTomlPath(line.slice(1, -1));
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const keyPath = splitTomlPath(line.slice(0, eq));
    if (keyPath.length === 0) continue;
    const fullPath = [...section, ...keyPath];
    const rhs = line.slice(eq + 1).trim();

    if (fullPath.length === 1) {
      const str = parseTomlStringValue(rhs);
      if (fullPath[0] === "model_provider" && str !== undefined) modelProvider = str;
      else if (fullPath[0] === "openai_base_url" && str !== undefined) openaiBaseUrl = str;
      continue;
    }
    if (fullPath[0] !== "model_providers" || fullPath.length < 3) continue;
    const providerId = fullPath[1]!;
    const entry = (modelProviders[providerId] ??= {});
    const field = fullPath[2]!;
    if (fullPath.length === 3) {
      if (field === "http_headers") {
        const inline = parseInlineStringTable(rhs);
        if (inline) entry.httpHeaders = { ...entry.httpHeaders, ...inline };
        continue;
      }
      const str = parseTomlStringValue(rhs);
      if (str === undefined) continue;
      if (field === "base_url") entry.baseUrl = str;
      else if (field === "wire_api") entry.wireApi = str;
      else if (field === "env_key") entry.envKey = str;
      else if (field === "experimental_bearer_token") entry.experimentalBearerToken = str;
    } else if (fullPath.length === 4 && field === "http_headers") {
      const str = parseTomlStringValue(rhs);
      if (str !== undefined) {
        entry.httpHeaders = { ...entry.httpHeaders, [fullPath[3]!]: str };
      }
    }
  }

  return {
    ...(modelProvider !== undefined ? { modelProvider } : {}),
    ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
    modelProviders,
  };
}

function codexLaunchArgModelProvider(launchArgs: string | undefined): string | undefined {
  const tokens = tokenizeCliArgs(launchArgs);
  let override: string | undefined;
  for (let i = 0; i < tokens.length && tokens[i] !== "--"; i++) {
    const token = tokens[i]!;
    let expr: string | undefined;
    if (token === "-c" || token === "--config") {
      expr = tokens[++i];
    } else if (token.startsWith("-c=")) {
      expr = token.slice(3);
    } else if (token.startsWith("--config=")) {
      expr = token.slice("--config=".length);
    }
    if (!expr) continue;
    const eq = expr.indexOf("=");
    if (eq === -1) continue;
    if (expr.slice(0, eq).trim() === "model_provider") {
      const raw = expr.slice(eq + 1).trim();
      override = parseTomlStringValue(raw) ?? raw;
    }
  }
  return override;
}

function resolveClaudeApiModelId(slug: string): string {
  const stripped = slug.replace(/\[[^\]]+\]$/, "").trim();
  const entry = resolveClaudeCatalogModel(BUNDLED_CLAUDE_MODEL_CATALOG, stripped);
  return entry?.apiModel ?? entry?.model.slug ?? stripped;
}

function fail(detail: string, cause?: unknown) {
  return Effect.fail(new ProviderRelayResolutionError({ detail, ...(cause ? { cause } : {}) }));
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

  let cachedGoogleToken:
    | { readonly fingerprint: string; readonly accessToken: string; readonly expiresAt: number }
    | undefined;

  const resolveSecretValue = Effect.fn("ProviderRelayResolver.resolveSecretValue")(function* (
    value: SettingsSecretValue | undefined,
    validateOnly: boolean,
  ): Effect.fn.Return<string, ProviderRelayResolutionError> {
    if (value === undefined) return "";
    if (typeof value === "string") {
      if (value === SECRET_REDACTED) {
        return yield* fail("A saved secret for the selected relay executor could not be read.");
      }
      return value.trim();
    }
    if (validateOnly) return "__secret_reference__";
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

  const resolveEnvironment = Effect.fn("ProviderRelayResolver.resolveEnvironment")(function* (
    variables: ProviderInstanceEnvironment | undefined,
    validateOnly: boolean,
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
    if (validateOnly) {
      return variables.map((variable) => ({
        ...variable,
        value: typeof variable.value === "string" ? variable.value : "__secret_reference__",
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

  const resolveInternal = Effect.fn("ProviderRelayResolver.resolveInternal")(function* (
    target: Extract<RelayTarget, { source: "provider" }>,
    validateOnly: boolean,
  ): Effect.fn.Return<ResolvedProviderBackend, ProviderRelayResolutionError> {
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
      const apiKey = yield* resolveSecretValue(generator.apiKey, validateOnly);
      const markers = endpointMarkers(baseUrl);
      if (generator.kind === "anthropic") {
        return {
          kind: "anthropic",
          baseUrl,
          ...(apiKey ? { apiKey } : {}),
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: markers,
        };
      }
      return {
        kind: "openai",
        baseUrl,
        apiKey,
        wireApi: "chat",
        model: target.model,
        ...(target.effort ? { effort: target.effort } : {}),
        forbiddenMarkers: markers,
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
      const resolvedEnv = yield* resolveEnvironment(entry.environment, validateOnly);
      const processEnv = yield* hostLayer.provide(
        mergeClaudeProcessEnvironment(claudeConfig, resolvedEnv, deps.hostEnvironment),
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
      if (rawBaseUrl !== undefined) {
        const baseUrl = validateRelayEndpoint(rawBaseUrl);
        if (!baseUrl) {
          return yield* fail(
            "The selected Claude instance uses an unsupported ANTHROPIC_BASE_URL for Orchestrator relay (use HTTPS, or HTTP on loopback).",
          );
        }
        const host = new URL(baseUrl).hostname;
        if (!apiKey && !authToken && !isLoopbackHost(host)) {
          return yield* fail(
            "The selected Claude instance has a custom ANTHROPIC_BASE_URL without ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY.",
          );
        }
        return {
          kind: "anthropic",
          baseUrl,
          ...(apiKey ? { apiKey } : {}),
          ...(authToken ? { authToken } : {}),
          model: resolveClaudeApiModelId(target.model),
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(baseUrl),
        };
      }
      if (apiKey !== undefined) {
        return {
          kind: "anthropic",
          baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
          apiKey,
          model: resolveClaudeApiModelId(target.model),
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(ANTHROPIC_DEFAULT_BASE_URL),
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
        if (validateOnly) {
          return {
            kind: "openai",
            baseUrl: OPENAI_DEFAULT_BASE_URL,
            apiKey: "__managed_codex__",
            wireApi: "responses",
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            forbiddenMarkers: endpointMarkers(OPENAI_DEFAULT_BASE_URL),
          };
        }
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
          kind: "openai",
          baseUrl: OPENAI_DEFAULT_BASE_URL,
          apiKey: accessToken,
          wireApi: "responses",
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(OPENAI_DEFAULT_BASE_URL),
        };
      }

      const resolvedEnv = yield* resolveEnvironment(entry.environment, validateOnly);
      const processEnv = yield* hostLayer.provide(
        mergeProviderInstanceEnvironment(resolvedEnv, deps.hostEnvironment),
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
        const apiKey =
          trimNonEmpty(provider.experimentalBearerToken) ??
          (provider.envKey ? trimNonEmpty(processEnv[provider.envKey]) : undefined) ??
          trimNonEmpty(processEnv.OPENAI_API_KEY) ??
          trimNonEmpty(authFile?.OPENAI_API_KEY) ??
          "";
        return {
          kind: "openai",
          baseUrl,
          apiKey,
          wireApi: provider.wireApi === "chat" ? "chat" : "responses",
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          ...(provider.httpHeaders ? { extraHeaders: provider.httpHeaders } : {}),
          forbiddenMarkers: endpointMarkers(baseUrl),
        };
      }

      const openAiKey =
        trimNonEmpty(processEnv.OPENAI_API_KEY) ?? trimNonEmpty(authFile?.OPENAI_API_KEY);
      if (openAiKey !== undefined) {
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
        return {
          kind: "openai",
          baseUrl,
          apiKey: openAiKey,
          wireApi: "responses",
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(baseUrl),
        };
      }

      const chatGptToken = trimNonEmpty(authFile?.tokens?.access_token);
      if (chatGptToken !== undefined) {
        const accountId = trimNonEmpty(authFile?.tokens?.account_id);
        return {
          kind: "codexChatGpt",
          baseUrl: CODEX_CHATGPT_BASE_URL,
          accessToken: chatGptToken,
          ...(accountId ? { accountId } : {}),
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: endpointMarkers(CODEX_CHATGPT_BASE_URL),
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
        const apiKey = yield* resolveSecretValue(targetSettings.apiKey, validateOnly);
        if (!apiKey) {
          return yield* fail(
            "The selected Antigravity instance needs a Gemini API key before it can run as a relay executor.",
          );
        }
        return {
          kind: "geminiApi",
          apiKey,
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          forbiddenMarkers: [],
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
      const acpDir = deps.path.join(directories.profile, "antigravity-acp");
      const tokenPath = deps.path.join(acpDir, "acp_token.json");
      const cliTokenPath = deps.path.join(acpDir, "antigravity-oauth-token");
      const origin =
        targetSettings.authMethod === "oauth-business"
          ? PROD_CLOUD_CODE_ORIGIN
          : DAILY_CLOUD_CODE_ORIGIN;
      const userAgent = antigravityUserAgent(deps.platform, deps.architecture);
      const now = yield* Clock.currentTimeMillis;

      if (yield* deps.fileSystem.exists(tokenPath).pipe(Effect.orElseSucceed(() => false))) {
        const token = yield* deps.fileSystem.readFileString(tokenPath).pipe(
          Effect.flatMap(decodeAntigravityTokenFile),
          Effect.mapError(
            (cause) =>
              new ProviderRelayResolutionError({
                detail: "Could not read credentials for the selected Antigravity instance.",
                cause,
              }),
          ),
        );
        if (validateOnly) {
          return {
            kind: "cloudCode",
            origin,
            accessToken: "__google_oauth__",
            ...(token.project_id ? { project: token.project_id } : {}),
            model: target.model,
            ...(target.effort ? { effort: target.effort } : {}),
            userAgent,
            forbiddenMarkers: [],
          };
        }
        const fingerprint = `${token.client_id}\0${token.refresh_token}\0${token.project_id ?? ""}`;
        let accessToken: string;
        if (
          cachedGoogleToken?.fingerprint === fingerprint &&
          cachedGoogleToken.expiresAt > now + 60_000
        ) {
          accessToken = cachedGoogleToken.accessToken;
        } else {
          const refreshed = yield* deps.httpClient
            .execute(
              HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
                HttpClientRequest.bodyUrlParams({
                  client_id: token.client_id,
                  client_secret: token.client_secret,
                  refresh_token: token.refresh_token,
                  grant_type: "refresh_token",
                }),
              ),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap((response) => response.json),
              Effect.flatMap(decodeGoogleTokenResponse),
              Effect.timeout("15 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderRelayResolutionError({
                    detail:
                      "Could not refresh Google sign-in for the selected Antigravity relay executor.",
                    cause,
                  }),
              ),
            );
          accessToken = refreshed.access_token;
          cachedGoogleToken = {
            fingerprint,
            accessToken,
            expiresAt: now + refreshed.expires_in * 1000,
          };
        }
        return {
          kind: "cloudCode",
          origin,
          accessToken,
          ...(token.project_id ? { project: token.project_id } : {}),
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          userAgent,
          forbiddenMarkers: [],
        };
      }

      if (yield* deps.fileSystem.exists(cliTokenPath).pipe(Effect.orElseSucceed(() => false))) {
        const stored = yield* deps.fileSystem.readFileString(cliTokenPath).pipe(
          Effect.flatMap(decodeAntigravityCliTokenFile),
          Effect.mapError(
            (cause) =>
              new ProviderRelayResolutionError({
                detail: "Could not read sign-in credentials for the selected Antigravity instance.",
                cause,
              }),
          ),
        );
        const expiryMs = stored.token.expiry ? Date.parse(stored.token.expiry) : Number.NaN;
        if (Number.isFinite(expiryMs) && expiryMs <= now + 30_000) {
          return yield* fail(
            "The selected Antigravity instance's Google sign-in has expired. Refresh models or start a turn on that instance to renew it.",
          );
        }
        return {
          kind: "cloudCode",
          origin,
          accessToken: stored.token.access_token,
          model: target.model,
          ...(target.effort ? { effort: target.effort } : {}),
          userAgent,
          forbiddenMarkers: [],
        };
      }

      return yield* fail(
        "Sign in to the selected Antigravity instance before using it as a relay executor.",
      );
    }

    if (entry.driver === "grok") {
      const resolvedEnv = yield* resolveEnvironment(entry.environment, validateOnly);
      const processEnv = yield* hostLayer.provide(
        mergeProviderInstanceEnvironment(resolvedEnv, deps.hostEnvironment),
      );
      const apiKey = trimNonEmpty(processEnv.XAI_API_KEY);
      if (!apiKey) {
        return yield* fail(
          "The selected Grok instance needs XAI_API_KEY before it can run as an Antigravity relay executor.",
        );
      }
      return {
        kind: "openai",
        baseUrl: XAI_BASE_URL,
        apiKey,
        wireApi: "chat",
        model: target.model,
        ...(target.effort ? { effort: target.effort } : {}),
        forbiddenMarkers: endpointMarkers(XAI_BASE_URL),
      };
    }

    return yield* fail(
      `The selected provider '${entry.driver}' runs through its own CLI session and cannot serve as an Antigravity relay executor.`,
    );
  });

  return {
    validate: (target: Extract<RelayTarget, { source: "provider" }>) =>
      resolveInternal(target, true).pipe(
        Effect.as<string | null>(null),
        Effect.catch((error) => Effect.succeed<string | null>(error.detail)),
      ),
    resolve: (target: Extract<RelayTarget, { source: "provider" }>) =>
      resolveInternal(target, false),
  };
}
