import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  AuthSettingsWriteScope,
} from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_IMPORT_BYTES,
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  ProjectMemoryEntry,
  ProjectMemoryEntryId,
  ProjectMemoryImportMarkdownInput,
  ProjectMemoryListEntriesInput,
} from "./projectMemory.ts";
import { DEFAULT_USER_MEMORY_MODE } from "./userMemory.ts";
import { WS_METHODS } from "./rpc.ts";
import { ModelPartnerPresetId } from "./modelPartner.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  isNullableProjectSettingsOverride,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("project memory settings, contracts, and client RPC scopes", () => {
  const projectId = ProjectId.make("project-memory-a");

  it("defaults projectMemoryMode to auto and validates environment and project patches", () => {
    expect(DEFAULT_SERVER_SETTINGS.projectMemoryMode).toBe(DEFAULT_PROJECT_MEMORY_MODE);
    expect(decodeServerSettings({}).projectMemoryMode).toBe("auto");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("projectMemoryMode");
    expect(isNullableProjectSettingsOverride("projectMemoryMode")).toBe(false);

    for (const mode of ["off", "read-only", "auto"] as const) {
      expect(decodeServerSettingsPatch({ projectMemoryMode: mode })).toEqual({
        projectMemoryMode: mode,
      });
      expect(
        decodeServerSettingsPatch({
          projectSettingsOverrides: { [projectId]: { projectMemoryMode: mode } },
        }).projectSettingsOverrides?.[projectId],
      ).toEqual({ projectMemoryMode: mode });
    }

    expect(() => decodeServerSettingsPatch({ projectMemoryMode: "invalid" })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { projectMemoryMode: "invalid" } },
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { projectMemoryMode: null } },
      }),
    ).toThrow();

    expect(requiredScopesForServerSettingsPatch({ projectMemoryMode: "auto" })).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { projectMemoryMode: "off" } },
      }),
    ).toEqual([AuthSettingsWriteScope]);
  });

  it("validates active and archived memory entries and hard limits", () => {
    const decodeEntry = Schema.decodeUnknownSync(ProjectMemoryEntry);
    const base = {
      id: ProjectMemoryEntryId.make("mem-1"),
      projectId,
      category: "DECISIONS" as const,
      title: "Use SQLite transactions",
      body: "Commit revisions and receipts in one transaction.",
      tags: ["sqlite"],
      files: [{ relativePath: "apps/server/src/projectMemory/ProjectMemoryService.ts", line: 12 }],
      source: {
        kind: "capture" as const,
        projectId,
        capturedAt: "2026-12-05T00:00:00.000Z",
      },
      revision: 1,
      generation: 1,
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
    };

    expect(decodeEntry({ ...base, status: "active" }).status).toBe("active");
    expect(
      decodeEntry({
        ...base,
        status: "archived",
        archivedAt: "2026-12-05T01:00:00.000Z",
        archiveReason: "manual",
      }).status,
    ).toBe("archived");

    // Multi-byte UTF-8 body exceeding byte limit must fail even under char limit.
    expect(() =>
      decodeEntry({
        ...base,
        status: "active",
        body: "中".repeat(Math.floor(PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES / 3) + 1),
      }),
    ).toThrow();

    const decodeListInput = Schema.decodeUnknownSync(ProjectMemoryListEntriesInput);
    expect(decodeListInput({ projectId, limit: PROJECT_MEMORY_MAX_PAGE_LIMIT }).limit).toBe(
      PROJECT_MEMORY_MAX_PAGE_LIMIT,
    );
    expect(() =>
      decodeListInput({ projectId, limit: PROJECT_MEMORY_MAX_PAGE_LIMIT + 1 }),
    ).toThrow();
    expect(() => decodeListInput({ projectId, limit: 0 })).toThrow();

    const decodeImportInput = Schema.decodeUnknownSync(ProjectMemoryImportMarkdownInput);
    expect(() => decodeImportInput({ projectId, markdown: "# Memory" })).toThrow();
    expect(() =>
      decodeImportInput({
        projectId,
        expectedRevision: 1,
        markdown: "a".repeat(PROJECT_MEMORY_MAX_IMPORT_BYTES + 1),
      }),
    ).toThrow();
  });

  it("guards MCP sign-in completion and local monitor commands", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.providerMcpSignInComplete, undefined)).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverGetAgyMonitorStatus, undefined)).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverStartAgyMonitor, undefined)).toEqual([
      AuthTerminalOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverStopAgyMonitor, undefined)).toEqual([
      AuthTerminalOperateScope,
    ]);
  });

  it("declares client-guarded scopes for every project memory RPC", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryGetSummary]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryListEntries]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryGetFrozenSnapshot]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemorySetMode]).toBe(AuthSettingsWriteScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryArchiveEntry]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryRestoreEntry]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryClear]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryRestoreCleared]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryPurge]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemoryImportMarkdown]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectMemorySubscribeEvents]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(
      clientRpcRequiredScopes(WS_METHODS.projectMemoryExportMarkdown, {
        projectId,
      }),
    ).toEqual([AuthOrchestrationReadScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.projectMemoryExportMarkdown, {
        projectId,
        writeManagedFile: true,
      }),
    ).toEqual([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
  });

  it("defaults userMemoryMode to auto and validates environment and project patches", () => {
    const projectId = ProjectId.make("project-user-memory");
    expect(DEFAULT_USER_MEMORY_MODE).toBe("auto");
    expect(DEFAULT_SERVER_SETTINGS.userMemoryMode).toBe("auto");
    expect(decodeServerSettings({}).userMemoryMode).toBe("auto");
    expect(decodeServerSettings({ userMemoryMode: "bogus", defaultAutoPull: true })).toMatchObject({
      userMemoryMode: "auto",
      defaultAutoPull: true,
    });
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("userMemoryMode");
    expect(isNullableProjectSettingsOverride("userMemoryMode")).toBe(false);
    for (const mode of ["off", "read-only", "auto"] as const) {
      expect(decodeServerSettingsPatch({ userMemoryMode: mode })).toEqual({
        userMemoryMode: mode,
      });
      expect(
        decodeServerSettingsPatch({
          projectSettingsOverrides: { [projectId]: { userMemoryMode: mode } },
        }).projectSettingsOverrides?.[projectId],
      ).toEqual({ userMemoryMode: mode });
    }
    expect(() => decodeServerSettingsPatch({ userMemoryMode: "invalid" })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { userMemoryMode: "invalid" } },
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { userMemoryMode: null } },
      }),
    ).toThrow();
    expect(requiredScopesForServerSettingsPatch({ userMemoryMode: "off" })).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { userMemoryMode: "off" } },
      }),
    ).toEqual([AuthSettingsWriteScope]);
  });
});

describe("model partner settings", () => {
  it("defaults to no partners and validates environment and project patches", () => {
    const projectId = ProjectId.make("project-model-partner");
    const preset = {
      id: "night-shift",
      name: "Night shift",
      implementer: { kind: "model", selection: { instanceId: "codex", model: "gpt-5.4" } },
      reviewer: { kind: "lead" },
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
    };
    expect(DEFAULT_SERVER_SETTINGS.modelPartners).toEqual([]);
    expect(DEFAULT_SERVER_SETTINGS.defaultModelPartnerId).toBeNull();
    expect(decodeServerSettings({}).modelPartners).toEqual([]);
    expect(decodeServerSettings({}).defaultModelPartnerId).toBeNull();
    // One unreadable preset drops alone instead of making the file fall back to defaults.
    expect(
      decodeServerSettings({
        defaultAutoPull: true,
        modelPartners: [{ ...preset, name: "  " }, preset],
      }),
    ).toMatchObject({ modelPartners: [preset], defaultAutoPull: true });
    expect(
      decodeServerSettingsPatch({ modelPartners: [preset], defaultModelPartnerId: "night-shift" }),
    ).toEqual({ modelPartners: [preset], defaultModelPartnerId: "night-shift" });
    expect(() =>
      decodeServerSettingsPatch({ modelPartners: [{ ...preset, name: "  " }] }),
    ).toThrow();
    expect(() => decodeServerSettingsPatch({ defaultModelPartnerId: "x".repeat(129) })).toThrow();
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("defaultModelPartnerId");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).not.toContain("modelPartners");
    expect(isNullableProjectSettingsOverride("defaultModelPartnerId")).toBe(true);
    expect(
      decodeServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { defaultModelPartnerId: null } },
      }).projectSettingsOverrides?.[projectId],
    ).toEqual({ defaultModelPartnerId: null });
    expect(
      requiredScopesForServerSettingsPatch({
        defaultModelPartnerId: ModelPartnerPresetId.make("night-shift"),
      }),
    ).toEqual([AuthSettingsWriteScope]);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);
