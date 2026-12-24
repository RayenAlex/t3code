import { describe, expect, it } from "vite-plus/test";
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "./sourceControlClients.ts";

import { providerClients } from "./providerClients.ts";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
} from "./providerSettingsForm.ts";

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
