import { describe, expect, it } from "vite-plus/test";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_UNIFIED_SETTINGS,
  makeProviderSettingsSchema,
  ProviderDriverKind,
  ProviderInstanceId,
  SettingsSecretValue,
  TrimmedString,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { providerClients } from "./providerDriverMeta";
import {
  deriveAntigravityOfficialRelayModelOptions,
  deriveAntigravityRelayProviderPickerData,
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it("links the Bitbucket API token description to token creation with the required scopes", () => {
    const settingsSchema = sourceControlClients.get("bitbucket").settings;
    if (settingsSchema === undefined) throw new Error("Bitbucket has no settings schema");
    const field = deriveProviderSettingsFields({ settingsSchema }).find(
      (candidate) => candidate.key === "apiToken",
    );
    const link = field?.descriptionLink;
    if (link === undefined) throw new Error("The API token description has no creation link");
    const url = new URL(link.href);

    expect(field).toMatchObject({
      control: "password",
      secret: true,
      description: "Reaches every repository your Atlassian account can.",
    });
    expect(link.label).toBe("Create an API token");
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://id.atlassian.com/manage-profile/security/api-tokens",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autofillToken: "",
      appId: "bitbucket",
      expiryDays: "30",
      selectedScopes: JSON.stringify([
        "read:user:bitbucket",
        "read:workspace:bitbucket",
        "read:repository:bitbucket",
        "write:repository:bitbucket",
        "admin:repository:bitbucket",
        "read:pullrequest:bitbucket",
        "write:pullrequest:bitbucket",
        "read:pipeline:bitbucket",
        "write:pipeline:bitbucket",
      ]),
    });
  });

  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveProviderSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("shows Antigravity credential fields only for the sign-in methods that read them, or while set", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"));
    expect(antigravity).toBeDefined();
    const keysFor = (value?: unknown) =>
      deriveProviderSettingsFields(antigravity!, value)
        .map((field) => field.key)
        .filter((key) => !key.startsWith("relay"));

    expect(keysFor({})).toEqual(["authMethod", "binaryPath"]);
    expect(
      keysFor({
        authMethod: "oauth-personal",
        apiKey: { provider: "vault", reference: "antigravity" },
        gcpLocation: "us-central1",
      }),
    ).toEqual(["authMethod", "apiKey", "gcpLocation", "binaryPath"]);
    expect(keysFor({ authMethod: "oauth-business" })).toEqual([
      "authMethod",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "gemini-api-key" })).toEqual([
      "authMethod",
      "apiKey",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "agent-platform" })).toEqual([
      "authMethod",
      "apiKey",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor()).toEqual(["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"]);
  });

  it("only shows relay role credentials for active external routes", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"))!;
    const relay = (config: unknown) =>
      deriveProviderSettingsFields(antigravity, config).filter((field) =>
        field.key.startsWith("relay"),
      );
    expect(relay({}).map((field) => field.key)).toEqual(["relayMode"]);
    const externalOnly = relay({ relayMode: "external-only" });
    expect(externalOnly.find((field) => field.key === "relayPlannerApiKey")?.secret).toBe(true);
    expect(externalOnly.find((field) => field.key === "relayExecutorApiKey")?.secret).toBe(true);
    expect(externalOnly.some((field) => field.key === "relayPlannerSource")).toBe(false);
    expect(externalOnly.find((field) => field.key === "relayExecutorSource")?.options).toEqual([
      { value: "external", label: "External API" },
      { value: "provider", label: "Connected T3 agent" },
    ]);
    const mixed = relay({ relayMode: "mixed", relayPlannerSource: "official" });
    expect(mixed.some((field) => field.key === "relayPlannerSource")).toBe(true);
    expect(mixed.some((field) => field.key === "relayPlannerModel")).toBe(true);
    expect(mixed.some((field) => field.key === "relayPlannerApiKey")).toBe(false);
    expect(mixed.some((field) => field.key === "relayExecutorApiKey")).toBe(true);
    expect(mixed.find((field) => field.key === "relayExecutorSource")?.options).toEqual([
      { value: "external", label: "External API" },
      { value: "official", label: "Google account catalog" },
      { value: "provider", label: "Connected T3 agent" },
    ]);

    const providerExecutor = deriveProviderSettingsFields(
      antigravity,
      {
        relayMode: "mixed",
        relayPlannerSource: "official",
        relayExecutorSource: "provider",
        relayExecutorInstanceId: "claudeAgent",
        relayExecutorModel: "claude-sonnet-4-6",
      },
      undefined,
      { hasRelayProviderPicker: true },
    ).filter((field) => field.key.startsWith("relayExecutor"));
    expect(providerExecutor.map((field) => field.key)).toEqual([
      "relayExecutorSource",
      "relayExecutorModel",
      "relayExecutorEffort",
    ]);
    expect(providerExecutor.find((field) => field.key === "relayExecutorModel")?.label).toBe(
      "Executor model",
    );

    const executorSourceField = providerExecutor.find(
      (field) => field.key === "relayExecutorSource",
    )!;
    expect(
      nextProviderConfigWithFieldValue(
        {
          relayMode: "mixed",
          relayExecutorSource: "provider",
          relayExecutorInstanceId: "claudeAgent",
          relayExecutorModel: "claude-sonnet-4-6",
        },
        executorSourceField,
        "external",
      ),
    ).toEqual({
      relayMode: "mixed",
      relayExecutorSource: "external",
      relayExecutorModel: "claude-sonnet-4-6",
    });
  });

  it("filters connected T3 agent picker entries and explains unsupported provider constraints", () => {
    const makeProvider = (
      instanceId: string,
      driver: string,
      overrides: Partial<ServerProvider> = {},
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      displayName: instanceId,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [{ slug: "default-m", name: "Default M", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      ...overrides,
    });

    const ownerId = ProviderInstanceId.make("antigravity_200");
    const claudeCustomId = ProviderInstanceId.make("claude_custom");
    const claudeOauthId = ProviderInstanceId.make("claude_oauth");
    const rayenId = ProviderInstanceId.make("antigravity_rayen");
    const otherRelayId = ProviderInstanceId.make("antigravity_other_relay");
    const museId = ProviderInstanceId.make("muse");
    const codexId = ProviderInstanceId.make("codex");

    const providers = [
      makeProvider(ownerId, "antigravity"),
      makeProvider(claudeCustomId, "claudeAgent", {
        auth: { status: "authenticated", type: "customEndpoint", label: "Custom API endpoint" },
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider(claudeOauthId, "claudeAgent", {
        auth: { status: "authenticated", type: "max", label: "Claude Max Subscription" },
        models: [
          { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
        ],
      }),
      makeProvider(codexId, "codex", {
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      }),
      makeProvider(rayenId, "antigravity", {
        auth: { status: "authenticated", type: "oauth-personal" },
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking",
                  type: "select",
                  role: "reasoning",
                  currentValue: "high",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          },
          {
            slug: "gemini-pro-orchestrator-neon",
            name: "Orchestrator (Neon)",
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider(otherRelayId, "antigravity", {
        models: [
          {
            slug: "t3-agy-relay-planner",
            name: "Orchestrator (custom)",
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider(museId, "muse"),
    ];

    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [otherRelayId]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: { relayMode: "mixed" },
        },
      },
    };

    const mixed = deriveAntigravityRelayProviderPickerData({
      entries: deriveProviderInstanceEntries(providers),
      settings,
      relayMode: "mixed",
      ownerInstanceId: ownerId,
    });

    expect(mixed.instanceEntries.map((entry) => entry.instanceId)).toEqual([
      claudeCustomId,
      claudeOauthId,
      codexId,
      rayenId,
    ]);
    expect(mixed.getModelDisabledReason(claudeCustomId, "claude-sonnet-4-6")).toBeNull();
    expect(mixed.getModelDisabledReason(claudeOauthId, "claude-opus-4-6")).toContain(
      "API key or custom API endpoint",
    );
    expect(mixed.getModelDisabledReason(codexId, "gpt-5.4")).toBeNull();
    expect(mixed.getModelDisabledReason(rayenId, "gemini-4-neon-high")).toBeNull();
    expect(mixed.modelOptionsByInstance.get(rayenId)?.map((model) => model.slug)).toEqual([
      "gemini-4-neon-high",
    ]);

    const externalOnly = deriveAntigravityRelayProviderPickerData({
      entries: deriveProviderInstanceEntries(providers),
      settings,
      relayMode: "external-only",
      ownerInstanceId: ownerId,
    });
    expect(externalOnly.getModelDisabledReason(rayenId, "gemini-4-neon-high")).toContain(
      "Google + external",
    );
  });

  it("turns official relay model fields into selects when Google catalog models are loaded", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"))!;
    const officialModels = [
      { value: "gemini-4-neon", label: "Gemini 4 Neon" },
      { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ];
    const mixedPlanner = deriveProviderSettingsFields(
      antigravity,
      { relayMode: "mixed", relayPlannerSource: "official" },
      undefined,
      { antigravityOfficialModels: officialModels },
    );
    expect(mixedPlanner.find((field) => field.key === "relayPlannerModel")).toMatchObject({
      control: "select",
      allowEmptyOption: true,
      placeholder: "Choose a model",
      options: officialModels,
    });
    expect(mixedPlanner.find((field) => field.key === "relayExecutorModel")).toMatchObject({
      control: "text",
    });

    const mixedExecutor = deriveProviderSettingsFields(
      antigravity,
      {
        relayMode: "mixed",
        relayExecutorSource: "official",
        relayExecutorModel: "legacy-google-model",
      },
      undefined,
      { antigravityOfficialModels: officialModels },
    );
    expect(mixedExecutor.find((field) => field.key === "relayExecutorModel")).toMatchObject({
      control: "select",
      allowEmptyOption: true,
      options: [{ value: "legacy-google-model", label: "legacy-google-model" }, ...officialModels],
    });

    const fallbackWithoutCatalog = deriveProviderSettingsFields(
      antigravity,
      { relayMode: "mixed", relayPlannerSource: "official" },
      undefined,
      { antigravityOfficialModels: [] },
    );
    expect(fallbackWithoutCatalog.find((field) => field.key === "relayPlannerModel")?.control).toBe(
      "text",
    );
  });

  it("collects standalone Google account Antigravity models and excludes presets and relay slots", () => {
    const makeProvider = (
      instanceId: string,
      overrides: Partial<ServerProvider>,
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: instanceId,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...overrides,
    });

    const options = deriveAntigravityOfficialRelayModelOptions(
      [
        makeProvider("codex", {
          driver: ProviderDriverKind.make("codex"),
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        }),
        makeProvider("antigravity_api", {
          auth: { status: "authenticated", type: "gemini-api-key" },
          models: [
            { slug: "gemini-api-only", name: "API Only", isCustom: false, capabilities: null },
          ],
        }),
        makeProvider("antigravity_main", {
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "thought_level",
                    label: "Thinking",
                    type: "select",
                    role: "reasoning",
                    currentValue: "high",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "XHigh" },
                    ],
                  },
                ],
              },
            },
            {
              slug: "gemini-pro-orchestrator-neon",
              name: "Orchestrator (Neon)",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "t3-agy-relay-abc123-planner",
              name: "Orchestrator (custom)",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: ANTIGRAVITY_DEFAULT_MODEL,
              name: "Default",
              isCustom: false,
              capabilities: null,
            },
            { slug: "my-custom", name: "My Custom", isCustom: true, capabilities: null },
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: null,
            },
          ],
        }),
        makeProvider("antigravity_preferred", {
          models: [
            {
              slug: "gemini-4-carbon",
              name: "Gemini 4 Carbon",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "thought_level",
                    label: "Thinking",
                    type: "select",
                    role: "reasoning",
                    currentValue: "high",
                    options: [
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            },
            { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          ],
        }),
      ],
      ProviderInstanceId.make("antigravity_preferred"),
    );

    expect(options).toEqual([
      { value: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
      { value: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
      { value: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { value: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
      { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ]);
  });

  it("does not store a text value its field's schema rejects", () => {
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();
    const autoCompactWindow = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "autoCompactWindow",
    );
    expect(autoCompactWindow).toBeDefined();

    for (const invalid of ["300k", "50000"]) {
      expect(
        nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
      ).toEqual({ launchArgs: "--x" });
    }
    expect(
      nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
    ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});

describe("toCommandArgumentRows", () => {
  it("keeps row ids across an outside edit unless a duplicate value lost a copy", () => {
    const rows = toCommandArgumentRows(["--a", "--b", "--x", "--x"]);
    const ids = rows.map((row) => row.id);

    expect(toCommandArgumentRows(["--b", "--x", "--x"], rows).map((row) => row.id)).toEqual(
      ids.slice(1),
    );
    const afterDuplicateRemoved = toCommandArgumentRows(["--a", "--b", "--x"], rows);
    expect(afterDuplicateRemoved.map((row) => row.id).slice(0, 2)).toEqual(ids.slice(0, 2));
    expect(ids).not.toContain(afterDuplicateRemoved[2]!.id);
  });
});
