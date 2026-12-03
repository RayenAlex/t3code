import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import { AntigravityKeyringError } from "../antigravityKeyring.ts";
import { makeProviderRelayResolver } from "./ProviderRelayResolver.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, FetchHttpClient.layer);

it.layer(testLayer)("makeProviderRelayResolver", (it) => {
  const ownerId = ProviderInstanceId.make("antigravity_relay");

  const buildResolver = (input: {
    readonly stateDir: string;
    readonly homeDirectory: string;
    readonly settings: ServerSettings;
    readonly relayMode?: "external-only" | "mixed";
    readonly hostEnvironment?: NodeJS.ProcessEnv;
    readonly readManagedCodexToken?: (
      id: ProviderInstanceId,
    ) => Effect.Effect<string, { readonly detail: string }>;
    readonly readAntigravityKeyringSecret?: Effect.Effect<
      string | undefined,
      AntigravityKeyringError
    >;
    readonly httpClient?: HttpClient.HttpClient;
    readonly secretValues?: Readonly<Record<string, string>>;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const httpClient = input.httpClient ?? (yield* HttpClient.HttpClient);
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      return makeProviderRelayResolver({
        ownerInstanceId: ownerId,
        relayMode: input.relayMode ?? "mixed",
        stateDir: input.stateDir,
        getSettings: Effect.succeed(input.settings),
        hostEnvironment: input.hostEnvironment ?? {},
        homeDirectory: input.homeDirectory,
        platform,
        architecture,
        fileSystem,
        path,
        digest,
        httpClient,
        secretResolver: input.secretValues
          ? {
              read: (refs) =>
                Effect.succeed(refs.map((ref) => input.secretValues?.[ref.reference])),
              invalidate: () => Effect.void,
              label: (provider) => Effect.succeed(provider),
            }
          : undefined,
        readManagedCodexToken: input.readManagedCodexToken,
        readAntigravityKeyringSecret: input.readAntigravityKeyringSecret,
      });
    });

  it.effect("resolves Claude custom API endpoints from instance env and settings.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
      const claudeHome = path.join(dir, ".claude-custom");
      yield* fs.makeDirectory(claudeHome, { recursive: true });
      yield* fs.writeFileString(
        path.join(claudeHome, "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://hub.example/anthropic",
            ANTHROPIC_AUTH_TOKEN: "hub-secret-token",
          },
        }),
      );
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { homePath: claudeHome },
          },
        },
      };
      const resolver = yield* buildResolver({ stateDir: dir, homeDirectory: dir, settings });
      const resolved = yield* resolver.resolve({
        source: "provider",
        instanceId: claudeId,
        model: "claude-sonnet-4-6[1m]",
        effort: "high",
      });
      expect(resolved).toMatchObject({
        kind: "anthropic",
        baseUrl: "https://hub.example/anthropic",
        authToken: "hub-secret-token",
        model: "claude-sonnet-4-6",
        effort: "high",
        forbiddenMarkers: ["https://hub.example", "hub.example"],
      });
    }),
  );

  it.effect("rejects Claude OAuth-only instances with a clear explanation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { homePath: path.join(dir, "empty-claude") },
          },
        },
      };
      const resolver = yield* buildResolver({ stateDir: dir, homeDirectory: dir, settings });
      const issue = yield* resolver.validate({
        source: "provider",
        instanceId: claudeId,
        model: "claude-sonnet-4-6",
      });
      expect(issue).toContain("API key or custom API endpoint");
    }),
  );

  it.effect("resolves Codex custom model_provider, ChatGPT auth.json, and managed Codex", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
      const customHome = path.join(dir, "codex-custom");
      yield* fs.makeDirectory(customHome, { recursive: true });
      yield* fs.writeFileString(
        path.join(customHome, "config.toml"),
        `
          [model_providers.gateway]
          base_url = "https://codex-gw.example/v1"
          wire_api = "chat"
          env_key = "GW_KEY"
        `,
      );

      const oauthHome = path.join(dir, "codex-oauth");
      yield* fs.makeDirectory(oauthHome, { recursive: true });
      yield* fs.writeFileString(
        path.join(oauthHome, "auth.json"),
        JSON.stringify({
          tokens: { access_token: "chatgpt-jwt", account_id: "acct_123" },
        }),
      );

      const customId = ProviderInstanceId.make("codex_custom");
      const oauthId = ProviderInstanceId.make("codex_oauth");
      const managedId = ProviderInstanceId.make("codex_managed");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [customId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { homePath: customHome, launchArgs: "-c model_provider=gateway" },
            environment: [{ name: "GW_KEY", value: "gw-secret", sensitive: true }],
          },
          [oauthId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { homePath: oauthHome },
          },
          [managedId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { setupMode: "managed" },
          },
        },
      };

      const resolver = yield* buildResolver({
        stateDir: dir,
        homeDirectory: dir,
        settings,
        readManagedCodexToken: () => Effect.succeed("managed-token-xyz"),
      });
      const [custom, oauth, managed] = yield* Effect.all([
        resolver.resolve({ source: "provider", instanceId: customId, model: "gpt-5.4" }),
        resolver.resolve({ source: "provider", instanceId: oauthId, model: "gpt-5.4" }),
        resolver.resolve({ source: "provider", instanceId: managedId, model: "gpt-5.4" }),
      ]);

      expect(custom).toMatchObject({
        kind: "openai",
        baseUrl: "https://codex-gw.example/v1",
        apiKey: "gw-secret",
        wireApi: "chat",
      });
      expect(oauth).toMatchObject({
        kind: "codexChatGpt",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        accessToken: "chatgpt-jwt",
        accountId: "acct_123",
      });
      expect(managed).toMatchObject({
        kind: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "managed-token-xyz",
        wireApi: "responses",
      });
    }),
  );

  it.effect(
    "resolves another direct Antigravity account and blocks relay chaining & external-only Google",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
        const otherId = ProviderInstanceId.make("antigravity_rayen");
        const relayOtherId = ProviderInstanceId.make("antigravity_other_relay");
        const apiKeyId = ProviderInstanceId.make("antigravity_api");
        const dirs = yield* resolveAntigravityInstanceDirectories(dir, otherId, false);
        const acpDir = path.join(dirs.profile, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        const expiry = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* fs.writeFileString(
          path.join(acpDir, "antigravity-oauth-token"),
          JSON.stringify({
            token: {
              access_token: "other-google-token",
              expiry,
            },
          }),
        );

        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [otherId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "oauth-personal" },
            },
            [relayOtherId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "oauth-personal", relayMode: "mixed" },
            },
            [apiKeyId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "gem-key-1" },
            },
          },
        };

        const mixedResolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "mixed",
        });
        const externalOnlyResolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "external-only",
        });

        const [cloudCode, geminiApi, relayChainIssue, externalOnlyIssue] = yield* Effect.all([
          mixedResolver.resolve({
            source: "provider",
            instanceId: otherId,
            model: "gemini-4-neon",
            effort: "xhigh",
          }),
          mixedResolver.resolve({
            source: "provider",
            instanceId: apiKeyId,
            model: "gemini-2.5-pro",
          }),
          mixedResolver.validate({
            source: "provider",
            instanceId: relayOtherId,
            model: "gemini-4-neon",
          }),
          externalOnlyResolver.validate({
            source: "provider",
            instanceId: otherId,
            model: "gemini-4-neon",
          }),
        ]);

        expect(cloudCode).toMatchObject({
          kind: "cloudCode",
          origin: "https://daily-cloudcode-pa.googleapis.com",
          accessToken: "other-google-token",
          model: "gemini-4-neon",
          effort: "xhigh",
        });
        expect(geminiApi).toMatchObject({
          kind: "geminiApi",
          apiKey: "gem-key-1",
          model: "gemini-2.5-pro",
        });
        expect(relayChainIssue).toContain("relay-enabled Antigravity");
        expect(externalOnlyIssue).toContain("External-only relay");
      }),
  );

  it.effect(
    "resolves text generators with secret references and rejects unsupported CLI-only drivers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
        const genId = ProviderInstanceId.make("openrouter");
        const museId = ProviderInstanceId.make("muse");
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          textGenerators: {
            [genId]: {
              kind: "openaiCompatible",
              label: "OpenRouter",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: { provider: SecretProviderId.make("vault"), reference: "or-key" },
              enabled: true,
            },
          },
          providerInstances: {
            [museId]: {
              driver: ProviderDriverKind.make("muse"),
              enabled: true,
              config: {},
            },
          },
        };

        const resolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          secretValues: { "or-key": "sk-or-123" },
        });
        const [resolvedGen, museIssue] = yield* Effect.all([
          resolver.resolve({
            source: "provider",
            instanceId: genId,
            model: "anthropic/claude-sonnet-4",
          }),
          resolver.validate({ source: "provider", instanceId: museId, model: "muse-1" }),
        ]);

        expect(resolvedGen).toMatchObject({
          kind: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-123",
          wireApi: "chat",
          model: "anthropic/claude-sonnet-4",
        });
        expect(museIssue).toContain("CLI session");
      }),
  );

  it.effect(
    "resolves oauth-business Antigravity executors via keyring fallback while keeping oauth-personal isolated",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
        const businessId = ProviderInstanceId.make("antigravity_enterprise");
        const personalId = ProviderInstanceId.make("antigravity_personal");
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [businessId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: {
                authMethod: "oauth-business",
                gcpProject: "corp-proj",
                gcpLocation: "us-central1",
              },
            },
            [personalId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "oauth-personal" },
            },
          },
        };

        const keyringToken = (expiry: string) =>
          JSON.stringify({
            token: { access_token: "enterprise-keyring-token", expiry },
          });

        const validResolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "mixed",
          readAntigravityKeyringSecret: Effect.succeed(keyringToken("2026-10-09T14:00:00Z")),
        });
        expect(
          yield* validResolver.validate({
            source: "provider",
            instanceId: businessId,
            model: "gemini-4-neon",
          }),
        ).toBeNull();
        expect(
          yield* validResolver.resolve({
            source: "provider",
            instanceId: businessId,
            model: "gemini-4-neon",
          }),
        ).toMatchObject({
          kind: "cloudCode",
          origin: "https://cloudcode-pa.googleapis.com",
          accessToken: "enterprise-keyring-token",
          model: "gemini-4-neon",
        });

        // Personal accounts must never read the shared OS keyring entry.
        const personalIssue = yield* validResolver.validate({
          source: "provider",
          instanceId: personalId,
          model: "gemini-4-neon",
        });
        expect(personalIssue).toContain("Sign in to the selected Antigravity instance");

        // Unified 60s expiry buffer rejects a keyring token with only 30s left.
        const expiringResolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "mixed",
          readAntigravityKeyringSecret: Effect.succeed(keyringToken("2026-10-09T12:00:30Z")),
        });
        const expiryIssue = yield* expiringResolver.validate({
          source: "provider",
          instanceId: businessId,
          model: "gemini-4-neon",
        });
        expect(expiryIssue).toContain("expired");

        const failingKeyringResolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "mixed",
          readAntigravityKeyringSecret: Effect.fail(
            new AntigravityKeyringError({ cause: new Error("keyring locked") }),
          ),
        });
        const keyringFailure = yield* failingKeyringResolver.validate({
          source: "provider",
          instanceId: businessId,
          model: "gemini-4-neon",
        });
        expect(keyringFailure).toContain("Could not read sign-in credentials");
      }),
  );

  it.effect(
    "validates acp_token.json without refreshing and caches refreshed tokens with a 60s buffer",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
        const targetId = ProviderInstanceId.make("antigravity_refreshable");
        const dirs = yield* resolveAntigravityInstanceDirectories(dir, targetId, false);
        const acpDir = path.join(dirs.profile, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(acpDir, "acp_token.json"),
          JSON.stringify({
            client_id: "cid",
            client_secret: "csec",
            refresh_token: "rtok",
            project_id: "proj-42",
          }),
        );

        let tokenCalls = 0;
        const mockHttp = HttpClient.make((request) =>
          Effect.sync(() => {
            tokenCalls++;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                access_token: `access-${tokenCalls}`,
                expires_in: 120,
              }),
            );
          }),
        );
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [targetId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "oauth-personal" },
            },
          },
        };
        const resolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          relayMode: "mixed",
          httpClient: mockHttp,
        });

        expect(
          yield* resolver.validate({
            source: "provider",
            instanceId: targetId,
            model: "gemini-4-neon",
          }),
        ).toBeNull();
        expect(tokenCalls).toBe(0);

        const first = yield* resolver.resolve({
          source: "provider",
          instanceId: targetId,
          model: "gemini-4-neon",
        });
        expect(first).toMatchObject({
          kind: "cloudCode",
          accessToken: "access-1",
          project: "proj-42",
        });
        expect(tokenCalls).toBe(1);

        // Within cache window (> 60s remaining) reuses the cached access token.
        yield* TestClock.adjust("50 seconds");
        const second = yield* resolver.resolve({
          source: "provider",
          instanceId: targetId,
          model: "gemini-4-neon",
        });
        expect(second).toMatchObject({ kind: "cloudCode", accessToken: "access-1" });
        expect(tokenCalls).toBe(1);

        // Inside the 60s expiry buffer triggers a fresh token exchange.
        yield* TestClock.adjust("15 seconds");
        const third = yield* resolver.resolve({
          source: "provider",
          instanceId: targetId,
          model: "gemini-4-neon",
        });
        expect(third).toMatchObject({ kind: "cloudCode", accessToken: "access-2" });
        expect(tokenCalls).toBe(2);
      }),
  );

  it.effect(
    "validates secret-referenced and managed targets without invoking secret or token readers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-resolver-" });
        const claudeId = ProviderInstanceId.make("claude_secret");
        const codexSecretId = ProviderInstanceId.make("codex_secret");
        const managedCodexId = ProviderInstanceId.make("codex_managed");
        const apiKeyId = ProviderInstanceId.make("antigravity_api");
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { homePath: path.join(dir, "empty-claude") },
              environment: [
                {
                  name: "ANTHROPIC_API_KEY",
                  value: { provider: SecretProviderId.make("vault"), reference: "anthropic-key" },
                  sensitive: true,
                },
              ],
            },
            [codexSecretId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { homePath: path.join(dir, "empty-codex") },
              environment: [
                {
                  name: "OPENAI_API_KEY",
                  value: { provider: SecretProviderId.make("vault"), reference: "openai-key" },
                  sensitive: true,
                },
              ],
            },
            [managedCodexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { setupMode: "managed" },
            },
            [apiKeyId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: {
                authMethod: "gemini-api-key",
                apiKey: { provider: SecretProviderId.make("vault"), reference: "gem" },
              },
            },
          },
        };
        const resolver = yield* buildResolver({
          stateDir: dir,
          homeDirectory: dir,
          settings,
          // Neither secretResolver nor readManagedCodexToken is provided: validate must not call them.
        });
        expect(
          yield* resolver.validate({
            source: "provider",
            instanceId: claudeId,
            model: "claude-sonnet-4-6",
          }),
        ).toBeNull();
        expect(
          yield* resolver.validate({
            source: "provider",
            instanceId: codexSecretId,
            model: "gpt-5.4",
          }),
        ).toBeNull();
        expect(
          yield* resolver.validate({
            source: "provider",
            instanceId: managedCodexId,
            model: "gpt-5.4",
          }),
        ).toBeNull();
        expect(
          yield* resolver.validate({
            source: "provider",
            instanceId: apiKeyId,
            model: "gemini-2.5-pro",
          }),
        ).toBeNull();
      }),
  );
});
