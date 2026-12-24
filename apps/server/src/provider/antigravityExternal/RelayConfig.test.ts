import { AntigravitySettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { mapSettingsSecrets, SECRET_REDACTED } from "../../settingsSecrets.ts";
import { resolveRelayConfig } from "./RelayConfig.ts";

const decode = Schema.decodeUnknownSync(AntigravitySettings);
const inputs = {
  relayPlannerModel: "remote-planner",
  relayPlannerBaseUrl: "https://api.example/v1",
  relayPlannerApiKey: "planner-test-key",
  relayExecutorModel: "remote-executor",
  relayExecutorBaseUrl: "http://127.0.0.1:1234/v1",
  relayExecutorApiKey: "executor-test-key",
};

it("retains official routing unless the experimental mode is explicitly enabled", () => {
  expect(resolveRelayConfig(decode(inputs))).toEqual({});
  expect(resolveRelayConfig(decode({ ...inputs, relayMode: "off" }))).toEqual({});
  expect(
    resolveRelayConfig(
      decode({ ...inputs, relayMode: "external-only", relayPlannerSource: "official" }),
    ),
  ).toMatchObject({
    config: { planner: { source: "external" }, executor: { source: "external" } },
  });
});

it("requires exactly one account model in mixed mode and supported sign-in for every relay", () => {
  expect(resolveRelayConfig(decode({ ...inputs, relayMode: "mixed" }))).toHaveProperty("issue");
  expect(
    resolveRelayConfig(decode({ ...inputs, relayMode: "mixed", relayExecutorSource: "official" })),
  ).toMatchObject({ config: { executor: { source: "official", model: "remote-executor" } } });
  expect(
    resolveRelayConfig(
      decode({
        ...inputs,
        relayMode: "mixed",
        relayPlannerSource: "official",
        relayExecutorSource: "official",
      }),
    ),
  ).toHaveProperty("issue");
  expect(
    resolveRelayConfig(
      decode({ ...inputs, relayMode: "external-only", authMethod: "gemini-api-key" }),
    ),
  ).toHaveProperty("issue");
});

it("rejects external URLs that can forward credentials to a different authority or unencrypted network", () => {
  for (const url of [
    "https://user:pass@example.com/v1",
    "https://oauth2.googleapis.com/v1",
    "http://10.0.0.4/v1",
    "https://api.example/v1?key=query",
  ]) {
    expect(
      resolveRelayConfig(
        decode({ ...inputs, relayMode: "external-only", relayPlannerBaseUrl: url }),
      ),
    ).toHaveProperty("issue");
  }
});

it("maps both role credentials through distinct provider secret slots", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        config: inputs,
      },
    },
  };
  const names = new Set<string>();
  const redacted = mapSettingsSecrets(settings, (secret) => {
    if (secret.value === inputs.relayPlannerApiKey || secret.value === inputs.relayExecutorApiKey) {
      names.add(secret.secretName);
    }
    return { value: "", redacted: true };
  });
  expect(names.size).toBe(2);
  expect(redacted.providerInstances[ProviderInstanceId.make("antigravity")]?.config).toMatchObject({
    relayPlannerApiKey: SECRET_REDACTED,
    relayExecutorApiKey: SECRET_REDACTED,
  });
  expect(JSON.stringify(redacted)).not.toContain("planner-test-key");
});

it("resolves a connected T3 provider executor in mixed and external-only modes and rejects self-targeting", () => {
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const ownerId = ProviderInstanceId.make("antigravity_relay");

  expect(
    resolveRelayConfig(
      decode({
        relayMode: "mixed",
        relayPlannerSource: "official",
        relayPlannerModel: "gemini-4-neon-high",
        relayExecutorSource: "provider",
        relayExecutorInstanceId: claudeId,
        relayExecutorModel: "claude-sonnet-4-6",
        relayExecutorEffort: "high",
      }),
      { instanceId: ownerId },
    ),
  ).toEqual({
    config: {
      planner: { source: "official", model: "gemini-4-neon-high" },
      executor: {
        source: "provider",
        instanceId: claudeId,
        model: "claude-sonnet-4-6",
        effort: "high",
      },
    },
  });

  expect(
    resolveRelayConfig(
      decode({
        ...inputs,
        relayMode: "external-only",
        relayExecutorSource: "provider",
        relayExecutorInstanceId: claudeId,
        relayExecutorModel: "claude-sonnet-4-6",
      }),
      { instanceId: ownerId },
    ),
  ).toMatchObject({
    config: {
      planner: { source: "external" },
      executor: { source: "provider", instanceId: claudeId, model: "claude-sonnet-4-6" },
    },
  });

  expect(
    resolveRelayConfig(
      decode({
        relayMode: "mixed",
        relayPlannerSource: "official",
        relayPlannerModel: "gemini-4-neon-high",
        relayExecutorSource: "provider",
        relayExecutorInstanceId: ownerId,
        relayExecutorModel: "gemini-4-neon",
      }),
      { instanceId: ownerId },
    ),
  ).toEqual({
    issue: "Choose a different T3 provider instance for the relay executor.",
  });

  expect(
    resolveRelayConfig(
      decode({
        relayMode: "mixed",
        relayPlannerSource: "official",
        relayPlannerModel: "gemini-4-neon-high",
        relayExecutorSource: "provider",
        relayExecutorModel: "claude-sonnet-4-6",
      }),
      { instanceId: ownerId },
    ),
  ).toHaveProperty("issue");
});
