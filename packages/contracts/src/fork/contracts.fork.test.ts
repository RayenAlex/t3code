import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "../auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "../clientRpcPermissions.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "../orchestrationV2.ts";
import { SafeDataSettings } from "../safeData.ts";
import { DEFAULT_PROJECT_MEMORY_MODE } from "../projectMemory.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

const decodeSafeDataDefaults = Schema.decodeSync(SafeDataSettings);
import { DEFAULT_USER_MEMORY_MODE } from "../userMemory.ts";
import { RpcScopeAuthorization, WS_METHODS, WsRpcGroup } from "../rpc.ts";
import {
  AntigravitySettings,
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  isNullableProjectSettingsOverride,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectSettingsOverrides,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "../settings.ts";
import {
  FORK_CLIENT_GUARDED_RPC_SCOPES,
  forkClientRpcRequiredScopes,
} from "./clientRpcPermissions.ts";
import { FORK_WS_METHODS, ForkWsRpcGroup } from "./rpc.ts";
import {
  ForkAntigravitySettingsFields,
  ForkProjectSettingsOverrideFields,
  ForkServerSettingsFields,
  ForkServerSettingsPatchFields,
  getProjectMemoryHttpGrant,
  isForkProviderScopePatchKey,
  projectMemoryHttpGrantMatches,
} from "./settings.ts";
import { normalizeTextGeneratorBaseUrl } from "../textGenerator.ts";

describe("fork contract composition", () => {
  it("keeps fork RPC tags disjoint from upstream tags without silent overwrites", () => {
    const forkKeys = Object.keys(FORK_WS_METHODS);
    const forkTags = [...ForkWsRpcGroup.requests.keys()];
    expect(forkKeys.length).toBeGreaterThan(0);
    expect(forkTags.length).toBe(forkKeys.length);
    expect(new Set(forkTags).size).toBe(forkTags.length);

    const forkKeySet = new Set(forkKeys);
    const upstreamMethodTags = Object.entries(WS_METHODS)
      .filter(([key]) => !forkKeySet.has(key))
      .map(([, tag]) => tag);
    expect(upstreamMethodTags.length).toBeGreaterThan(0);
    const upstreamTagSet: ReadonlySet<string> = new Set(upstreamMethodTags);

    expect(forkTags.filter((tag) => upstreamTagSet.has(tag))).toEqual([]);
    const forkTagSet: ReadonlySet<string> = new Set(forkTags);
    expect(Object.values(ORCHESTRATION_V2_WS_METHODS).filter((tag) => forkTagSet.has(tag))).toEqual(
      [],
    );

    const allMethodTags = Object.values(WS_METHODS);
    for (const [key, tag] of Object.entries(FORK_WS_METHODS)) {
      expect((WS_METHODS as Record<string, string>)[key]).toBe(tag);
      expect(allMethodTags.filter((candidate) => candidate === tag)).toHaveLength(1);
      expect(WsRpcGroup.requests.has(tag)).toBe(true);
    }
    expect(new Set(allMethodTags).size).toBe(allMethodTags.length);

    const allRegisteredTags = new Set([
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_V2_WS_METHODS),
    ]);
    expect(WsRpcGroup.requests.size).toBe(allRegisteredTags.size);
    for (const tag of upstreamMethodTags) {
      expect(WsRpcGroup.requests.has(tag)).toBe(true);
    }
  });

  it("attaches RpcScopeAuthorization to every fork RPC after merging", () => {
    expect(ForkWsRpcGroup.requests.size).toBeGreaterThan(0);
    const unmergedRpcs: ReadonlyArray<{ readonly middlewares: ReadonlySet<unknown> }> = [
      ...ForkWsRpcGroup.requests.values(),
    ];
    expect(unmergedRpcs).toHaveLength(ForkWsRpcGroup.requests.size);
    for (const unmergedRpc of unmergedRpcs) {
      expect(unmergedRpc.middlewares.has(RpcScopeAuthorization)).toBe(false);
    }
    for (const [tag, unmergedRpc] of ForkWsRpcGroup.requests) {
      const mergedRpc = WsRpcGroup.requests.get(tag);
      expect(mergedRpc).toBeDefined();
      expect(mergedRpc?.middlewares.has(RpcScopeAuthorization)).toBe(true);
      expect(mergedRpc?.payloadSchema).toBe(unmergedRpc.payloadSchema);
      expect(mergedRpc?.successSchema).toBe(unmergedRpc.successSchema);
    }
    for (const rpc of WsRpcGroup.requests.values()) {
      expect(rpc.middlewares.has(RpcScopeAuthorization)).toBe(true);
    }
  });

  it("preserves fork settings defaults, forward-compatible decoding, and scoped keys", () => {
    expect(DEFAULT_SERVER_SETTINGS.projectMemoryMode).toBe(DEFAULT_PROJECT_MEMORY_MODE);
    expect(DEFAULT_SERVER_SETTINGS.userMemoryMode).toBe(DEFAULT_USER_MEMORY_MODE);
    expect(DEFAULT_SERVER_SETTINGS.defaultModelPartnerId).toBeNull();
    expect(DEFAULT_SERVER_SETTINGS.modelPartners).toEqual([]);
    expect(DEFAULT_SERVER_SETTINGS.magpieGlmQuota).toBeNull();
    expect(DEFAULT_SERVER_SETTINGS.safeData).toEqual(decodeSafeDataDefaults({}));

    const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
    const fallback = decodeSettings({ userMemoryMode: "future-mode", projectMemoryMode: "off" });
    expect(fallback.userMemoryMode).toBe(DEFAULT_USER_MEMORY_MODE);
    expect(fallback.projectMemoryMode).toBe("off");

    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS[2]).toBe("defaultModelPartnerId");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS.slice(-2)).toEqual([
      "projectMemoryMode",
      "userMemoryMode",
    ]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toEqual(
      expect.arrayContaining(["defaultModelPartnerId", "projectMemoryMode", "userMemoryMode"]),
    );
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).not.toContain("modelPartners");
    expect(isNullableProjectSettingsOverride("defaultModelPartnerId")).toBe(true);
    expect(isNullableProjectSettingsOverride("projectMemoryMode")).toBe(false);
    expect(isNullableProjectSettingsOverride("userMemoryMode")).toBe(false);

    for (const key of Object.keys(ForkServerSettingsFields)) {
      expect(Object.hasOwn(ServerSettings.fields, key)).toBe(true);
    }
    for (const key of Object.keys(ForkServerSettingsPatchFields)) {
      expect(Object.hasOwn(ServerSettingsPatch.fields, key)).toBe(true);
      expect(Object.hasOwn(ClientServerSettingsPatch.fields, key)).toBe(true);
    }
    for (const key of Object.keys(ForkProjectSettingsOverrideFields)) {
      expect(Object.hasOwn(ProjectSettingsOverrides.fields, key)).toBe(true);
    }
    expect(
      Object.keys(AntigravitySettings.fields).filter((key) =>
        Object.hasOwn(ForkAntigravitySettingsFields, key),
      ),
    ).toHaveLength(Object.keys(ForkAntigravitySettingsFields).length);
  });

  it("keeps fork settings patch scopes and client RPC guard scopes equivalent", () => {
    expect(requiredScopesForServerSettingsPatch({ magpieGlmQuota: null })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ projectMemoryMode: "off" })).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ userMemoryMode: "off" })).toEqual([
      AuthSettingsWriteScope,
    ]);

    const guardedForkMethods = Object.keys(FORK_CLIENT_GUARDED_RPC_SCOPES);
    expect(guardedForkMethods.length).toBeGreaterThan(0);
    const forkMethodTags = Object.values(FORK_WS_METHODS);
    for (const [method, scope] of Object.entries(FORK_CLIENT_GUARDED_RPC_SCOPES)) {
      expect(forkMethodTags).toContain(method);
      expect((CLIENT_GUARDED_RPC_SCOPES as Record<string, string>)[method]).toBe(scope);
      expect(clientRpcRequiredScopes(method, undefined)).toEqual([scope]);
    }

    expect(
      clientRpcRequiredScopes(FORK_WS_METHODS.projectMemoryExportMarkdown, {
        projectId: "project-1",
        writeManagedFile: true,
      }),
    ).toEqual([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    expect(
      clientRpcRequiredScopes(FORK_WS_METHODS.projectMemoryExportMarkdown, {
        projectId: "project-1",
        writeManagedFile: false,
      }),
    ).toEqual([AuthOrchestrationReadScope]);

    expect(
      clientRpcRequiredScopes(FORK_WS_METHODS.gitRemoteAuthResume, {
        permitId: "permit-1",
        mode: "credentials",
        remember: true,
      }),
    ).toEqual([AuthSourceControlWriteScope, AuthSettingsWriteScope]);
    expect(
      clientRpcRequiredScopes(FORK_WS_METHODS.gitRemoteAuthResume, {
        permitId: "permit-1",
        mode: "credentials",
        remember: false,
      }),
    ).toEqual([AuthSourceControlWriteScope]);
    expect(forkClientRpcRequiredScopes("upstream.method", {})).toBeUndefined();
  });
});

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeSettingsPatch = Schema.decodeSync(ServerSettingsPatch);
const isSettingsPatch = Schema.is(ServerSettingsPatch);
const GRANT_A = ProviderInstanceId.make("a");
const TEAM_A = ProviderInstanceId.make("teamA");
const TEAM_B = ProviderInstanceId.make("teamB");

describe("project memory HTTP grants", () => {
  const decodeGrants = (raw: unknown) =>
    decodeSettings({ projectMemoryHttpGrants: raw }).projectMemoryHttpGrants;

  it("is off until granted, and an entry this server cannot read opens nothing else", () => {
    expect(decodeGrants(undefined)).toEqual({});
    expect(decodeGrants(null)).toEqual({});
    expect(decodeGrants("nope")).toEqual({});
    expect(
      decodeGrants({
        teamA: { kind: "openaiCompatible", baseUrl: "HTTPS://API.Example.com:443/Team-A/v1/" },
        teamB: { kind: "openaiCompatible", baseUrl: "https://api.example.com/team-b/v1" },
        future: { kind: "gemini", baseUrl: "https://api.example.com/v1" },
        credentialed: { kind: "openaiCompatible", baseUrl: "https://user:pw@api.example.com/v1" },
        broken: {
          kind: "openaiCompatible",
          baseUrl: "https://api.example.com/v1",
          includeConversationSummary: "yes",
        },
        anthropic: {
          kind: "anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          includeConversationSummary: true,
          apiKey: "dropped",
        },
      }),
    ).toEqual({
      teamA: {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com/Team-A/v1",
        includeConversationSummary: false,
      },
      teamB: {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com/team-b/v1",
        includeConversationSummary: false,
      },
      anthropic: {
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        includeConversationSummary: true,
      },
    });
  });

  it("folds scheme, host, port and trailing slash but keeps the whole path", () => {
    const grants = decodeGrants({
      a: { kind: "openaiCompatible", baseUrl: "HTTPS://API.Example.com:443/team-a/v1/" },
    });
    expect(grants[GRANT_A]!.baseUrl).toBe("https://api.example.com/team-a/v1");
    const generator = {
      kind: "openaiCompatible",
      baseUrl: "https://api.example.com/team-b/v1",
    } as const;
    expect(projectMemoryHttpGrantMatches(grants[GRANT_A]!, generator)).toBe(false);
    expect(
      projectMemoryHttpGrantMatches(grants[GRANT_A]!, {
        kind: "openaiCompatible",
        baseUrl: "http://API.example.com:443/team-a/v1/",
      }),
    ).toBe(false);
    expect(
      projectMemoryHttpGrantMatches(grants[GRANT_A]!, {
        kind: "anthropic",
        baseUrl: "https://api.example.com/team-a/v1",
      }),
    ).toBe(false);
    expect(
      projectMemoryHttpGrantMatches(grants[GRANT_A]!, {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com:443/team-a/v1/",
      }),
    ).toBe(true);
  });

  it("drops only the grant whose folded address grows too long to hold", () => {
    // Each character outside ASCII becomes nine once percent-encoded, so an address that fits
    // as written may not fit once folded.
    const wide = `https://api.example.com/${"汉".repeat(256)}`;
    expect(wide.length).toBeLessThanOrEqual(2048);
    expect(normalizeTextGeneratorBaseUrl(wide)?.length).toBeGreaterThan(2048);
    expect(
      decodeGrants({
        [TEAM_A]: { kind: "openaiCompatible", baseUrl: wide },
        [TEAM_B]: { kind: "openaiCompatible", baseUrl: "https://api.example.com/team-b/v1" },
      }),
    ).toEqual({
      [TEAM_B]: {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com/team-b/v1",
        includeConversationSummary: false,
      },
    });
  });

  it("takes a whole grant or a null that revokes it, and refuses what is not a bare address", () => {
    expect(
      decodeSettingsPatch({
        projectMemoryHttpGrants: {
          [TEAM_A]: null,
          [TEAM_B]: {
            kind: "anthropic",
            baseUrl: "https://api.anthropic.com/v1",
            includeConversationSummary: true,
          },
        },
      }).projectMemoryHttpGrants,
    ).toEqual({
      [TEAM_A]: null,
      [TEAM_B]: {
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        includeConversationSummary: true,
      },
    });
    for (const baseUrl of [
      "not a url",
      "https://user:pw@api.anthropic.com/v1",
      "https://a.test/v1?k=1",
    ]) {
      expect(
        isSettingsPatch({
          projectMemoryHttpGrants: { teamB: { kind: "anthropic", baseUrl } },
        }),
      ).toBe(false);
    }
  });

  it("takes provider authority to change, where the memory mode takes settings write", () => {
    expect(isForkProviderScopePatchKey("projectMemoryHttpGrants")).toBe(true);
    expect(isForkProviderScopePatchKey("projectMemoryMode")).toBe(false);
    expect(Object.keys(ForkServerSettingsFields)).toContain("projectMemoryHttpGrants");
    expect(Object.keys(ForkServerSettingsPatchFields)).toContain("projectMemoryHttpGrants");
    expect(
      requiredScopesForServerSettingsPatch({ projectMemoryHttpGrants: { [TEAM_A]: null } }),
    ).toEqual([AuthProvidersManageScope]);
    expect(requiredScopesForServerSettingsPatch({ projectMemoryMode: "off" })).toEqual([
      AuthSettingsWriteScope,
    ]);
  });

  it("keeps the readable grants when another entry's id or shape is from a newer server", () => {
    // An entry with fields this server does not know is still readable, and loses only those.
    expect(
      decodeGrants({
        teamA: { kind: "openaiCompatible", baseUrl: "https://api.example.com/team-a/v1" },
        future: {
          kind: "openaiCompatible",
          baseUrl: "https://api.example.com/team-b/v1",
          scope: "project:xyz",
          expiresAt: "2027-01-01T00:00:00.000Z",
        },
        broken: { kind: "openaiCompatible" },
      }),
    ).toEqual({
      teamA: {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com/team-a/v1",
        includeConversationSummary: false,
      },
      future: {
        kind: "openaiCompatible",
        baseUrl: "https://api.example.com/team-b/v1",
        includeConversationSummary: false,
      },
    });

    // A key that is not an id is skipped on its own; the grants beside it survive.
    for (const key of ["", " padded", "two words"]) {
      const grants = decodeGrants({
        [key]: { kind: "openaiCompatible", baseUrl: "https://api.example.com/v1" },
        teamA: { kind: "openaiCompatible", baseUrl: "https://api.example.com/team-a/v1" },
      });
      expect(Object.keys(grants)).toEqual(["teamA"]);
    }
  });

  it("normalizes only a bare http(s) address", () => {
    expect(normalizeTextGeneratorBaseUrl("HTTPS://API.Example.com:443/team-a/v1/")).toBe(
      "https://api.example.com/team-a/v1",
    );
    expect(normalizeTextGeneratorBaseUrl("HTTP://Example.com:80/v1")).toBe("http://example.com/v1");
    // A bare trailing separator names nothing and reaches the same endpoint.
    expect(normalizeTextGeneratorBaseUrl("https://api.example.com/v1?")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeTextGeneratorBaseUrl("https://api.example.com/v1#")).toBe(
      "https://api.example.com/v1",
    );
    for (const rejected of [
      "ftp://api.example.com/v1",
      "file:///etc/passwd",
      "https://user:pw@api.example.com/v1",
      "https://api.example.com/v1?token=abc",
      "https://api.example.com/v1#section",
      "api.example.com/v1",
      "",
    ]) {
      expect(normalizeTextGeneratorBaseUrl(rejected)).toBeNull();
    }
  });

  it("matches a grant only when both addresses are ones it can read", () => {
    const grant = {
      kind: "openaiCompatible" as const,
      baseUrl: "https://a.test/v1",
      includeConversationSummary: false,
    };
    for (const baseUrl of ["https://u:p@a.test/v1", "https://a.test/v1?x=1", "ftp://a.test/v1"]) {
      expect(projectMemoryHttpGrantMatches(grant, { ...grant, baseUrl })).toBe(false);
      expect(projectMemoryHttpGrantMatches({ ...grant, baseUrl }, grant)).toBe(false);
    }
  });

  it("reads a grant only from the map itself, never through the prototype chain", () => {
    const grant = {
      kind: "openaiCompatible" as const,
      baseUrl: "https://a.test/v1",
      includeConversationSummary: false,
    };
    const inherited = Object.create({ teamA: grant }) as Record<string, typeof grant>;
    expect(getProjectMemoryHttpGrant(inherited, TEAM_A)).toBeUndefined();
    expect(getProjectMemoryHttpGrant({ teamA: grant }, TEAM_A)).toBe(grant);
    const own = Object.create({ toString: grant }) as Record<string, typeof grant>;
    expect(getProjectMemoryHttpGrant(own, ProviderInstanceId.make("toString"))).toBeUndefined();
  });
});
