import { describe, expect, it } from "vite-plus/test";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  makeProviderSettingsSchema,
  ProviderDriverKind,
  ProviderInstanceId,
  SettingsSecretValue,
  TrimmedString,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { providerClients } from "./providerDriverMeta";
import {
  deriveAntigravityOfficialRelayModelOptions,
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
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
    expect(externalOnly.some((field) => field.key.endsWith("Source"))).toBe(false);
    const mixed = relay({ relayMode: "mixed", relayPlannerSource: "official" });
    expect(mixed.some((field) => field.key === "relayPlannerSource")).toBe(true);
    expect(mixed.some((field) => field.key === "relayPlannerModel")).toBe(true);
    expect(mixed.some((field) => field.key === "relayPlannerApiKey")).toBe(false);
    expect(mixed.some((field) => field.key === "relayExecutorApiKey")).toBe(true);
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
            // Preferred instance may not have probed thinking levels yet; inherit from another instance.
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

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps rows when an equal value arrives with a new identity", () => {
    const draft = seedRowsDraft(["a"], toRows);
    expect(reconcileRowsDraft(draft, ["a"], equal, toRows)).toBe(draft);
  });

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
