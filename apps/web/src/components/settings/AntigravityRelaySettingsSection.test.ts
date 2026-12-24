import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  deriveAntigravityOfficialRelayModelOptions,
  deriveAntigravityRelayProviderPickerData,
} from "./AntigravityRelaySettingsSection";

describe("Antigravity relay settings helpers", () => {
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
});
