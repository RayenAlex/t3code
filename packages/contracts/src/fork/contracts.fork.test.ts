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
} from "./settings.ts";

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
