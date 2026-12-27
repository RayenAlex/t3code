import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  ModelPartnerPreset as ModelPartnerPresetSchema,
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ModelPartnerPolicy,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelPartnerInstancesFromProviders,
  type PartnerTurnSubagent,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import type { PendingBackgroundWorkTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { createModelSelection, modelPartnerBindingsEqual } from "@t3tools/shared/model";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  buildModelPartnerPolicy,
  commonModelPartnerPresets,
  createModelPartnerChangeTracker,
  decodeModelPartnerRoleTarget,
  describeModelPartner,
  encodeModelPartnerRoleTarget,
  isModelPartnerPresetActive,
  LEGACY_MODEL_PARTNER_POLICY_FORM,
  type ModelPartnerCatalog,
  modelPartnerAvailability,
  modelPartnerEnvironmentIds,
  modelPartnerMissingModels,
  modelPartnerModelLabel,
  type ModelPartnerPolicyForm,
  type ModelPartnerPolicyLimit,
  MODEL_PARTNER_LEAD_FIX_ROUND_CHOICES,
  MODEL_PARTNER_REVIEW_ROUND_CHOICES,
  MODEL_PARTNER_STALLED_ROUND_CHOICES,
  type ModelPartnerPresetDraft,
  modelPartnerSummary,
  modelPartnerTargetIsLead,
  type PartnerEnvironmentState,
  parseModelPartnerPolicyForm,
  partnerSlashCommandOfPrompt,
  pickModelPartnerRoleTarget,
  resolveDraftModelPartner,
  resolveModelPartnerReasoningSelect,
  resolvePartnerSlashAction,
  threadCanRunModelPartner,
  toggleModelPartnerReviewDimension,
  withModelPartnerPolicyLimit,
  withModelPartnerReasoningOption,
  withRecommendedModelPartnerPolicyBudget,
} from "./modelPartner.logic";
import {
  deriveTurnPartnerSource,
  turnPartnerNotice,
  turnPartnerStateFromSource,
  type TurnPartnerSource,
} from "./turnModelPartner.logic";

const lead = { kind: "lead" } as const;
const claude = ProviderInstanceId.make("claudeAgent");
const reviewer: ModelSelection = { instanceId: claude, model: "claude-opus-4-6" };
const partner: ThreadModelPartnerBinding = {
  presetId: null,
  name: "Night shift",
  implementer: lead,
  reviewer: { kind: "model", selection: reviewer },
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};
const preset = {
  id: ModelPartnerPresetId.make("night-shift"),
  name: "Night Shift",
  implementer: lead,
  reviewer: null,
  reviewTrigger: "manual",
  maxFixRounds: 0,
} as const;
const settings = {
  modelPartners: [preset],
  defaultModelPartnerId: preset.id,
  projectSettingsOverrides: {},
};

describe("encodeModelPartnerRoleTarget / pickModelPartnerRoleTarget", () => {
  it("keeps remote and local same-name models distinct and clears environmentId when switching to local", () => {
    const remoteEnv = EnvironmentId.make("environment:remote");
    const remoteTarget = {
      kind: "model" as const,
      environmentId: remoteEnv,
      selection: {
        instanceId: claude,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    };
    const localTarget = {
      kind: "model" as const,
      selection: { instanceId: claude, model: "claude-opus-4-6" },
    };
    const encodedRemote = encodeModelPartnerRoleTarget(remoteTarget);
    const encodedLocal = encodeModelPartnerRoleTarget(localTarget);
    expect(encodedRemote).not.toBe(encodedLocal);
    expect(decodeModelPartnerRoleTarget(encodedRemote)).toEqual({
      kind: "model",
      environmentId: remoteEnv,
      selection: { instanceId: claude, model: "claude-opus-4-6" },
    });
    expect(decodeModelPartnerRoleTarget(encodedLocal)).toEqual(localTarget);
    // Picking the same remote target preserves its options; picking same-name local drops environmentId and remote options.
    expect(pickModelPartnerRoleTarget(encodedRemote, remoteTarget)).toBe(remoteTarget);
    expect(pickModelPartnerRoleTarget(encodedLocal, remoteTarget)).toEqual(localTarget);
    // Switching back to the preserved initial remote target restores its options.
    expect(pickModelPartnerRoleTarget(encodedRemote, localTarget, remoteTarget)).toBe(remoteTarget);
  });
});

describe("resolveDraftModelPartner", () => {
  it("follows the default partner until the draft picks, and an explicit solo beats the default", () => {
    const inherited = resolveDraftModelPartner(undefined, settings, null);
    expect(inherited?.presetId).toBe(preset.id);
    expect(resolveDraftModelPartner(null, settings, null)).toBeNull();
    expect(resolveDraftModelPartner(partner, settings, null)).toBe(partner);
    // A project that turned the default off leaves a new draft solo.
    expect(
      resolveDraftModelPartner(undefined, { ...settings, defaultModelPartnerId: null }, null),
    ).toBeNull();
  });
});

describe("/partner commands", () => {
  const presets = [preset];

  it("reads a command only when the whole prompt is that command", () => {
    expect(partnerSlashCommandOfPrompt("  /partner ")).toEqual({ kind: "open" });
    expect(partnerSlashCommandOfPrompt("/partner off")).toEqual({ kind: "off" });
    expect(partnerSlashCommandOfPrompt("/partner night SHIFT")).toEqual({
      kind: "select",
      query: "night SHIFT",
    });
    // A command quoted inside a longer message is text for the model, not a command.
    expect(partnerSlashCommandOfPrompt("Explain /partner off\nand /partner")).toBeNull();
    expect(partnerSlashCommandOfPrompt("review /partner")).toBeNull();
  });

  it("applies a named preset, clears to solo, or opens the picker when nothing matches", () => {
    expect(resolvePartnerSlashAction({ kind: "open" }, presets)).toEqual({ kind: "open" });
    expect(resolvePartnerSlashAction({ kind: "off" }, presets)).toEqual({ kind: "solo" });
    expect(resolvePartnerSlashAction({ kind: "select", query: "night shift" }, presets)).toEqual({
      kind: "preset",
      preset,
    });
    expect(resolvePartnerSlashAction({ kind: "select", query: "day shift" }, presets)).toEqual({
      kind: "open",
    });
  });
});

describe("threadCanRunModelPartner", () => {
  const own = { lineage: { relationshipToParent: null } };

  it("offers a partner on a draft and on a thread a person drives", () => {
    expect(threadCanRunModelPartner(undefined)).toBe(true);
    expect(threadCanRunModelPartner(own)).toBe(true);
  });

  it("refuses a thread that is not a person's own, as the server does before a turn", () => {
    expect(
      threadCanRunModelPartner({ lineage: { relationshipToParent: null, sideChat: true } }),
    ).toBe(false);
    expect(
      threadCanRunModelPartner({ lineage: { relationshipToParent: null, workflowStep: true } }),
    ).toBe(false);
    expect(threadCanRunModelPartner({ lineage: { relationshipToParent: "subagent" } })).toBe(false);
    expect(threadCanRunModelPartner({ ...own, delegatedFrom: {} as never })).toBe(false);
    expect(threadCanRunModelPartner({ ...own, launchedFrom: {} as never })).toBe(false);
    expect(threadCanRunModelPartner({ ...own, workflowRun: {} as never })).toBe(false);
  });
});

const codex = ProviderInstanceId.make("codex");
const project = ProjectId.make("project:acme");

function provider(input: {
  instanceId: ProviderInstanceId;
  models: ReadonlyArray<string>;
  enabled?: boolean;
  installed?: boolean;
  authenticated?: boolean;
  pending?: boolean;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: null,
    status: "ready",
    auth: { status: input.authenticated === false ? "unauthenticated" : "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: {} })),
    ...(input.pending === true ? { modelsPending: true } : {}),
    slashCommands: [],
    skills: [],
  };
}

/** The picker's catalog: every provider's rows, as its own list says or as `listed` overrides them. */
function catalogOf(
  providers: ReadonlyArray<ServerProvider>,
  listed: Partial<Record<string, ReadonlyArray<string>>> = {},
): ModelPartnerCatalog {
  return {
    instanceEntries: deriveProviderInstanceEntries(providers),
    modelOptionsByInstance: new Map(
      providers.map((entry) => [
        entry.instanceId,
        (listed[entry.instanceId] ?? entry.models.map((model) => model.slug)).map((slug) => ({
          slug,
          name: slug,
        })),
      ]),
    ),
  };
}

const withProjectClaudeOff = {
  ...DEFAULT_UNIFIED_SETTINGS,
  projectSettingsOverrides: { [project]: { providerInstances: { [claude]: { enabled: false } } } },
};

describe("modelPartnerAvailability", () => {
  const opus = {
    kind: "model",
    selection: { instanceId: claude, model: "claude-opus-4-6" },
  } as const;
  const sonnet = {
    kind: "model",
    selection: { instanceId: claude, model: "claude-sonnet-4-6" },
  } as const;
  const reviewed = { implementer: lead, reviewer: opus };
  const claudeOnly = [provider({ instanceId: claude, models: ["claude-opus-4-6"] })];
  const available = (input: {
    partner: Parameters<typeof modelPartnerAvailability>[0]["partner"];
    settings?: typeof DEFAULT_UNIFIED_SETTINGS;
    catalog?: ModelPartnerCatalog | null;
    environmentState?: (environmentId: EnvironmentId) => PartnerEnvironmentState;
  }) =>
    modelPartnerAvailability({
      partner: input.partner,
      settings: input.settings ?? DEFAULT_UNIFIED_SETTINGS,
      projectId: project,
      catalog: input.catalog === undefined ? catalogOf(claudeOnly) : input.catalog,
      leadSelection: null,
      ...(input.environmentState === undefined ? {} : { environmentState: input.environmentState }),
    });

  it("reads a provider the project switched off as off, whatever the server still lists for it", () => {
    expect(available({ partner: reviewed })).toEqual({
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    expect(available({ partner: reviewed, settings: withProjectClaudeOff })).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: opus.selection, reason: "disabled" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("refuses a model its provider's catalog does not list, an empty catalog included", () => {
    // An empty list that is not still loading offers nothing, so it fails closed.
    expect(
      available({ partner: reviewed, catalog: catalogOf(claudeOnly, { claudeAgent: [] }) }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: opus.selection, reason: "model" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    expect(available({ partner: { implementer: lead, reviewer: sonnet } }).missingRoles).toEqual([
      { role: "reviewer", selection: sonnet.selection, reason: "model" },
    ]);
    // A provider nothing provides at all is missing too.
    const gone = available({
      partner: {
        implementer: lead,
        reviewer: { kind: "model", selection: { instanceId: codex, model: "gpt-5.6" } },
      },
    });
    expect(gone.missingRoles[0]?.reason).toBe("instance");
  });

  it("holds nothing against a catalog still on its way, and reads a signed-out provider as not ready", () => {
    const loading = provider({ instanceId: claude, models: [], pending: true });
    expect(
      available({ partner: reviewed, catalog: catalogOf([loading], { claudeAgent: [] }) }),
    ).toMatchObject({
      status: "ready",
    });
    const signedOut = available({
      partner: reviewed,
      catalog: catalogOf([
        provider({ instanceId: claude, models: ["claude-opus-4-6"], authenticated: false }),
      ]),
    });
    expect(signedOut.missingRoles[0]?.reason).toBe("not-ready");
    const notInstalled = available({
      partner: reviewed,
      catalog: catalogOf([
        provider({ instanceId: claude, models: ["claude-opus-4-6"], installed: false }),
      ]),
    });
    expect(notInstalled.missingRoles[0]?.reason).toBe("not-ready");
  });

  it("flags a role on a linked environment this client sees disconnected or with a bad remote catalog", () => {
    const laptop = EnvironmentId.make("environment:laptop");
    const partner = { implementer: lead, reviewer: { ...opus, environmentId: laptop } };
    // Connected without a loaded remote catalog is unverified (non-blocking), not silently verified ready.
    expect(available({ partner, environmentState: () => "connected" })).toEqual({
      status: "unverified",
      missingRoles: [],
      unverifiedRoles: [
        {
          role: "reviewer",
          selection: opus.selection,
          environmentId: laptop,
          reason: "remote-catalog-unverified",
        },
      ],
      sameModelWarning: false,
    });
    // Once the remote catalog is loaded, signed-out/disabled/missing models are flagged unavailable.
    expect(
      available({
        partner,
        environmentState: () => ({
          status: "connected",
          instances: buildModelPartnerInstancesFromProviders([
            provider({ instanceId: claude, models: ["claude-opus-4-6"], authenticated: false }),
          ]),
        }),
      }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [
        {
          role: "reviewer",
          selection: opus.selection,
          environmentId: laptop,
          reason: "not-ready",
        },
      ],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    expect(
      available({
        partner,
        environmentState: () => ({
          status: "connected",
          instances: buildModelPartnerInstancesFromProviders([
            provider({ instanceId: claude, models: ["claude-opus-4-6"] }),
          ]),
        }),
      }).status,
    ).toBe("ready");
    expect(available({ partner, environmentState: () => "disconnected" })).toEqual({
      status: "unavailable",
      missingRoles: [
        {
          role: "reviewer",
          selection: opus.selection,
          environmentId: laptop,
          reason: "environment-unreachable",
        },
      ],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("leaves a role on an environment this client does not have to the server", () => {
    const elsewhere = EnvironmentId.make("environment:elsewhere");
    const offline = EnvironmentId.make("environment:offline");
    const partner = { implementer: lead, reviewer: { ...opus, environmentId: elsewhere } };
    expect(available({ partner, environmentState: () => "unknown" }).status).toBe("ready");
    // Without any say on environments, nothing is held against them.
    expect(available({ partner }).status).toBe("ready");
    // An unknown environment on one role must not mask a disconnected environment on the other.
    const mixed = {
      implementer: { ...opus, environmentId: elsewhere },
      reviewer: { ...opus, environmentId: offline },
    };
    expect(
      available({
        partner: mixed,
        environmentState: (id) => (id === offline ? "disconnected" : "unknown"),
      }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [
        {
          role: "reviewer",
          selection: opus.selection,
          environmentId: offline,
          reason: "environment-unreachable",
        },
      ],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("reads nothing without a catalog, where the server checks again before a turn", () => {
    expect(
      available({ partner: reviewed, settings: withProjectClaudeOff, catalog: null }).status,
    ).toBe("ready");
  });
});

describe("isModelPartnerPresetActive", () => {
  const edited: ModelPartnerPreset = {
    id: ModelPartnerPresetId.make("night-shift"),
    name: "Night shift",
    implementer: lead,
    reviewer: { kind: "model", selection: reviewer },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
  };
  // The thread bound the preset before its reviewer changed.
  const bound: ThreadModelPartnerBinding = {
    presetId: edited.id,
    name: edited.name,
    implementer: lead,
    reviewer: { kind: "model", selection: { instanceId: claude, model: "claude-sonnet-4-6" } },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
  };

  it("marks a preset as in use only when the thread runs all it binds", () => {
    expect(isModelPartnerPresetActive(edited, bound)).toBe(false);
    expect(isModelPartnerPresetActive(edited, { ...bound, reviewer: edited.reviewer })).toBe(true);
    // A renamed preset is a different partner too.
    expect(
      isModelPartnerPresetActive(
        { ...edited, name: "Night owl" },
        { ...bound, reviewer: edited.reviewer },
      ),
    ).toBe(false);
    expect(isModelPartnerPresetActive(edited, null)).toBe(false);
  });
});

describe("commonModelPartnerPresets", () => {
  const alpha: ModelPartnerPreset = {
    id: ModelPartnerPresetId.make("alpha"),
    name: "Alpha",
    implementer: lead,
    reviewer: null,
    reviewTrigger: "manual",
    maxFixRounds: 0,
  };
  const beta: ModelPartnerPreset = {
    ...alpha,
    id: ModelPartnerPresetId.make("beta"),
    name: "Beta",
  };
  const withPresets = (...presets: ReadonlyArray<ModelPartnerPreset>) => ({
    settings: { modelPartners: presets },
  });

  it("keeps only the presets every selected environment holds with the same definition", () => {
    const laptop = { ...alpha, lastUsedAt: "2026-01-02T00:00:00.000Z" };
    expect(
      commonModelPartnerPresets([withPresets(alpha, beta), withPresets(laptop, beta)]).map(
        (preset) => preset.id,
      ),
    ).toEqual(["alpha", "beta"]);
  });

  it("drops a preset an environment lacks, or holds under another definition", () => {
    const edited = { ...alpha, name: "Alpha two" };
    expect(
      commonModelPartnerPresets([withPresets(alpha, beta), withPresets(beta)]).map((p) => p.id),
    ).toEqual(["beta"]);
    // The same id under another name is another partner there, so it is not offered.
    expect(
      commonModelPartnerPresets([withPresets(alpha, beta), withPresets(edited, beta)]).map(
        (p) => p.id,
      ),
    ).toEqual(["beta"]);
    expect(commonModelPartnerPresets([withPresets(alpha), withPresets(edited)])).toEqual([]);
  });

  it("keeps a single environment's presets as they are, and none for no target", () => {
    expect(commonModelPartnerPresets([withPresets(alpha, beta)])).toEqual([alpha, beta]);
    expect(commonModelPartnerPresets([])).toEqual([]);
  });
});

describe("createModelPartnerChangeTracker", () => {
  const target = {
    environmentId: EnvironmentId.make("environment:toggle"),
    threadId: ThreadId.make("thread:toggle"),
  };
  const solo: ThreadModelPartnerBinding | null = null;

  it("keeps a quick switch back to solo while the first pick is still on its way", () => {
    const tracker = createModelPartnerChangeTracker();
    // A solo thread is asked for a partner, and the shell has not caught up.
    const answerPick = tracker.begin(target, partner, tracker.desired(target, solo));
    expect(tracker.desired(target, solo)).toBe(partner);
    // So solo is a change to send, not the no-op the shell would make it.
    const answerSolo = tracker.begin(target, solo, solo);
    expect(tracker.desired(target, solo)).toBe(solo);
    // The pick is answered first, which says nothing of the later ask.
    answerPick(true);
    expect(tracker.desired(target, partner)).toBe(solo);
    answerSolo(true);
    // The thread shows the last ask, so asking for it again is a no-op.
    expect(tracker.desired(target, solo)).toBe(solo);
  });

  it("lets a pick that failed be asked for again", () => {
    const tracker = createModelPartnerChangeTracker();
    tracker.begin(target, partner, tracker.desired(target, solo))(false);
    expect(tracker.desired(target, solo)).toBe(solo);
  });

  it("follows the thread once another change moved it after its own was answered", () => {
    const tracker = createModelPartnerChangeTracker();
    tracker.begin(target, partner, tracker.desired(target, solo))(true);
    // The shell caught up, so the thread is where it is.
    expect(tracker.desired(target, partner)).toBe(partner);
    // Another device cleared the partner before this client's own change was shown.
    tracker.begin(target, partner, solo)(true);
    expect(tracker.desired(target, solo)).toBe(partner);
    const cleared: ThreadModelPartnerBinding = { ...partner, reviewer: null };
    expect(tracker.desired(target, cleared)).toBe(cleared);
  });
});

describe("Model Partner v2 planner, effort, and execution policy helpers", () => {
  const reasoningDescriptor: ProviderOptionDescriptor = {
    id: "reasoningEffort",
    type: "select",
    label: "Effort",
    role: "reasoning",
    options: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
      { id: "high", label: "High" },
    ],
  };
  const codexProvider: ServerProvider = {
    ...provider({ instanceId: codex, models: ["gpt-5.4"] }),
    driver: ProviderDriverKind.make("codex"),
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: { optionDescriptors: [reasoningDescriptor] },
      },
    ],
  };
  const claudeProvider = provider({ instanceId: claude, models: ["claude-opus-4-6"] });
  const v2Catalog = catalogOf([codexProvider, claudeProvider]);
  const gptHigh: ModelSelection = {
    instanceId: codex,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const opusMed: ModelSelection = {
    instanceId: claude,
    model: "claude-opus-4-6",
    options: [{ id: "effort", value: "medium" }],
  };

  it("collects planner environment IDs alongside implementer and reviewer", () => {
    const plannerEnv = EnvironmentId.make("environment:planner");
    const reviewEnv = EnvironmentId.make("environment:review");
    expect(
      modelPartnerEnvironmentIds({
        planner: { kind: "model", selection: opusMed, environmentId: plannerEnv },
        implementer: lead,
        reviewer: { kind: "model", selection: gptHigh, environmentId: reviewEnv },
      }),
    ).toEqual([plannerEnv, reviewEnv]);
  });

  it("formats configured reasoning effort in model labels, summaries, and missing role lists", () => {
    expect(modelPartnerModelLabel(v2Catalog, gptHigh)).toBe("gpt-5.4 (High)");
    expect(modelPartnerModelLabel(v2Catalog, gptHigh, { includeOptions: false })).toBe("gpt-5.4");
    expect(
      modelPartnerSummary(
        {
          planner: { kind: "model", selection: opusMed },
          implementer: { kind: "model", selection: gptHigh },
          reviewer: { kind: "model", selection: opusMed },
        },
        v2Catalog,
        mSource,
      ),
    ).toBe("claude-opus-4-6 (Medium) · gpt-5.4 (High) → claude-opus-4-6 (Medium)");
    expect(
      modelPartnerMissingModels(
        {
          status: "unavailable",
          missingRoles: [{ role: "planner", selection: opusMed, reason: "disabled" }],
          unverifiedRoles: [],
          sameModelWarning: false,
        },
        v2Catalog,
        mSource,
      ),
    ).toBe("planner (claude-opus-4-6 (Medium))");
  });

  it("isolates remote model labels from local catalog names and effort descriptors on same-name models", () => {
    const remoteEnv = EnvironmentId.make("environment:remote-label");
    const customLocalProvider: ServerProvider = {
      ...codexProvider,
      models: [
        {
          slug: "gpt-5.4",
          name: "Local Codex 5.4",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                label: "Effort",
                role: "reasoning",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "Local Turbo High" },
                ],
              },
            ],
          },
        },
      ],
    };
    const customCatalog = catalogOf([customLocalProvider]);
    expect(modelPartnerModelLabel(customCatalog, gptHigh)).toBe("gpt-5.4 (Local Turbo High)");
    expect(modelPartnerModelLabel(customCatalog, gptHigh, { remote: true })).toBe("GPT-5.4 (High)");
    const prefixedCatalog = catalogOf([
      {
        ...codexProvider,
        models: [
          {
            slug: "up/codex/gpt-6.3-astra",
            name: "up/codex/gpt-6.3-astra",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "account:bigmodel-individual-coding-plan\\GLM-5.4",
            name: "BigModel Individual Coding Plan › GLM-5.4",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
    ]);
    expect(
      modelPartnerSummary(
        {
          planner: {
            kind: "model",
            selection: createModelSelection(codexProvider.instanceId, "up/codex/gpt-6.3-astra"),
          },
          implementer: {
            kind: "model",
            selection: createModelSelection(
              codexProvider.instanceId,
              "account:bigmodel-individual-coding-plan\\GLM-5.4",
            ),
          },
          reviewer: {
            kind: "model",
            selection: createModelSelection(codexProvider.instanceId, "up/codex/gpt-6.3-astra"),
          },
        },
        prefixedCatalog,
        mSource,
      ),
    ).toBe("gpt-6.3-astra · GLM-5.4 → gpt-6.3-astra");
    expect(
      modelPartnerSummary(
        {
          implementer: { kind: "model", selection: gptHigh, environmentId: remoteEnv },
          reviewer: { kind: "model", selection: gptHigh },
        },
        customCatalog,
        mSource,
      ),
    ).toBe("GPT-5.4 (High) → gpt-5.4 (Local Turbo High)");
    expect(
      modelPartnerMissingModels(
        {
          status: "unavailable",
          missingRoles: [
            {
              role: "implementer",
              selection: gptHigh,
              environmentId: remoteEnv,
              reason: "environment-unreachable",
            },
          ],
          unverifiedRoles: [],
          sameModelWarning: false,
        },
        customCatalog,
        mSource,
      ),
    ).toBe("implementer (GPT-5.4 (High))");
  });

  it("includes implementationPolicy in describeModelPartner only when implementer is a separate model", () => {
    expect(
      describeModelPartner(
        {
          planner: { kind: "model", selection: opusMed },
          implementer: { kind: "model", selection: gptHigh },
          reviewer: { kind: "model", selection: opusMed },
          implementationPolicy: "manual",
          reviewTrigger: "on-code-change",
          maxFixRounds: 1,
        },
        v2Catalog,
        mSource,
      ).detail,
    ).toBe("On request · Reviews when code changed · 1 fix round");
    expect(
      describeModelPartner(
        {
          implementer: lead,
          reviewer: null,
          implementationPolicy: "always",
          reviewTrigger: "manual",
          maxFixRounds: 0,
        },
        v2Catalog,
        mSource,
      ).detail,
    ).toBe("No review step");
  });

  it("scopes availability checks to requested roles so an unavailable planner does not disable reviewer", () => {
    const partnerWithOffPlanner = {
      planner: { kind: "model" as const, selection: opusMed },
      implementer: lead,
      reviewer: { kind: "model" as const, selection: gptHigh },
    };
    const all = modelPartnerAvailability({
      partner: partnerWithOffPlanner,
      settings: withProjectClaudeOff,
      projectId: project,
      catalog: v2Catalog,
      leadSelection: null,
    });
    expect(all.status).toBe("unavailable");
    expect(all.missingRoles.map((entry) => entry.role)).toEqual(["planner"]);

    const reviewerOnly = modelPartnerAvailability({
      partner: partnerWithOffPlanner,
      settings: withProjectClaudeOff,
      projectId: project,
      catalog: v2Catalog,
      leadSelection: null,
      roles: ["reviewer"],
    });
    expect(reviewerOnly.status).toBe("ready");
    expect(reviewerOnly.missingRoles).toEqual([]);
  });

  it("resolves reasoning select choices and updates effort while preserving unrelated options", () => {
    const resolved = resolveModelPartnerReasoningSelect(v2Catalog, {
      instanceId: codex,
      model: "gpt-5.4",
    });
    expect(resolved?.descriptor.id).toBe("reasoningEffort");
    expect(resolved?.currentValue).toBe("medium");
    expect(resolved?.choices.map((choice) => choice.id)).toEqual(["low", "medium", "high"]);

    const updated = withModelPartnerReasoningOption(
      {
        kind: "model",
        selection: {
          instanceId: codex,
          model: "gpt-5.4",
          options: [{ id: "fastMode", value: true }],
        },
      },
      "reasoningEffort",
      "high",
    );
    expect(updated).toEqual({
      kind: "model",
      selection: {
        instanceId: codex,
        model: "gpt-5.4",
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "high" },
        ],
      },
    });
  });
});

describe("Model Partner v3 advanced policy form", () => {
  const legacy = LEGACY_MODEL_PARTNER_POLICY_FORM;
  const sonnet: ModelSelection = { instanceId: claude, model: "claude-sonnet-4-6" };
  const presetOf = (policy: ModelPartnerPolicy | undefined): ModelPartnerPreset => ({
    id: ModelPartnerPresetId.make("night-shift"),
    name: "Night shift",
    implementer: { kind: "model", selection: sonnet },
    reviewer: { kind: "model", selection: reviewer },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
    ...(policy === undefined ? {} : { policy }),
  });
  /** The draft the editor saves from a preset, built as its submit builds one. */
  const draftOf = (preset: ModelPartnerPreset): ModelPartnerPresetDraft => {
    const { id: _id, lastUsedAt: _lastUsedAt, policy: _policy, ...fields } = preset;
    const policy = buildModelPartnerPolicy(parseModelPartnerPolicyForm(preset));
    return { ...fields, ...(policy === undefined ? {} : { policy }) };
  };

  it("starts a new preset on the recommended round limits, saved without the default choices", () => {
    expect(parseModelPartnerPolicyForm(null)).toEqual({
      planningPolicy: "smart",
      executionPreference: "balanced",
      maxLeadFixRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxLeadFixRounds,
      maxReviewRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxReviewRounds,
      maxStalledRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxStalledRounds,
      reviewDimensions: ["code", "requirements"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
    expect(buildModelPartnerPolicy(parseModelPartnerPolicyForm(null))).toEqual({
      maxLeadFixRounds: 2,
      maxReviewRounds: 4,
      maxStalledRounds: 2,
    });
  });

  it("leaves a preset saved before the policy without one until something in it is set", () => {
    expect(parseModelPartnerPolicyForm(presetOf(undefined))).toEqual(legacy);
    expect(buildModelPartnerPolicy(legacy)).toBeUndefined();
    expect(draftOf(presetOf(undefined))).not.toHaveProperty("policy");
    expect(draftOf(presetOf({}))).not.toHaveProperty("policy");
    // Choices stored at their default read the same as unset, so they are not kept on their own.
    expect(
      draftOf(presetOf({ planningPolicy: "smart", executionPreference: "balanced" })),
    ).not.toHaveProperty("policy");
  });

  it("saves each limit and choice only as far as it departs from an unset policy", () => {
    expect(buildModelPartnerPolicy({ ...legacy, maxReviewRounds: 3 })).toEqual({
      maxReviewRounds: 3,
    });
    // Zero is a limit of its own, not an unset one.
    expect(buildModelPartnerPolicy({ ...legacy, maxLeadFixRounds: 0 })).toEqual({
      maxLeadFixRounds: 0,
    });
    expect(buildModelPartnerPolicy({ ...legacy, planningPolicy: "always" })).toEqual({
      planningPolicy: "always",
    });
    expect(
      buildModelPartnerPolicy({ ...legacy, executionPreference: "quota", maxStalledRounds: 1 }),
    ).toEqual({ executionPreference: "quota", maxStalledRounds: 1 });
    expect(
      buildModelPartnerPolicy({
        ...legacy,
        planningPolicy: "manual",
        executionPreference: "speed",
        maxLeadFixRounds: 3,
        maxReviewRounds: 6,
        maxStalledRounds: 3,
      }),
    ).toEqual({
      planningPolicy: "manual",
      executionPreference: "speed",
      maxLeadFixRounds: 3,
      maxReviewRounds: 6,
      maxStalledRounds: 3,
    });
  });

  it("fills the recommended budgets over any limits while keeping the choices, and sets one limit at a time", () => {
    const custom: ModelPartnerPolicyForm = {
      planningPolicy: "manual",
      executionPreference: "quota",
      maxLeadFixRounds: 0,
      maxReviewRounds: null,
      maxStalledRounds: 3,
      reviewDimensions: ["code"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    };
    const filled = withRecommendedModelPartnerPolicyBudget(custom);
    expect(filled).toEqual({
      planningPolicy: "manual",
      executionPreference: "quota",
      maxLeadFixRounds: 2,
      maxReviewRounds: 4,
      maxStalledRounds: 2,
      reviewDimensions: ["code"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
    expect(custom).toEqual({
      planningPolicy: "manual",
      executionPreference: "quota",
      maxLeadFixRounds: 0,
      maxReviewRounds: null,
      maxStalledRounds: 3,
      reviewDimensions: ["code"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
    expect(withModelPartnerPolicyLimit(filled, "maxLeadFixRounds", 0)).toEqual({
      ...filled,
      maxLeadFixRounds: 0,
    });
    expect(withModelPartnerPolicyLimit(filled, "maxReviewRounds", null)).toEqual({
      ...filled,
      maxReviewRounds: null,
    });
    expect(withModelPartnerPolicyLimit(filled, "maxStalledRounds", 1)).toEqual({
      ...filled,
      maxStalledRounds: 1,
    });
    expect(filled.maxReviewRounds).toBe(4);
  });

  it("keeps a preset's policy through the editor into the binding a thread takes", () => {
    const policy: ModelPartnerPolicy = {
      planningPolicy: "always",
      executionPreference: "quota",
      maxLeadFixRounds: 1,
      maxReviewRounds: 3,
      maxStalledRounds: 2,
    };
    const saved = presetOf(policy);
    const draft = draftOf(saved);
    expect(draft).toEqual({
      name: "Night shift",
      implementer: saved.implementer,
      reviewer: saved.reviewer,
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
      policy,
    });
    const binding: ThreadModelPartnerBinding = { ...draft, presetId: saved.id };
    expect(binding.policy).toEqual(policy);
    expect(binding).toEqual(toThreadModelPartnerBinding(saved));
    // A default dropped on the way leaves a thread on the preset all the same.
    const explicit = presetOf({
      planningPolicy: "smart",
      executionPreference: "balanced",
      maxReviewRounds: 2,
    });
    const normalized = toThreadModelPartnerBinding({ ...draftOf(explicit), id: explicit.id });
    expect(normalized.policy).toEqual({ maxReviewRounds: 2 });
    expect(modelPartnerBindingsEqual(toThreadModelPartnerBinding(explicit), normalized)).toBe(true);
  });

  it("offers only the limits the contract accepts", () => {
    const decode = Schema.decodeUnknownSync(ModelPartnerPresetSchema);
    const limits = [
      ["maxLeadFixRounds", MODEL_PARTNER_LEAD_FIX_ROUND_CHOICES],
      ["maxReviewRounds", MODEL_PARTNER_REVIEW_ROUND_CHOICES],
      ["maxStalledRounds", MODEL_PARTNER_STALLED_ROUND_CHOICES],
    ] as const satisfies ReadonlyArray<readonly [ModelPartnerPolicyLimit, ReadonlyArray<number>]>;
    for (const [limit, choices] of limits) {
      const withLimit = (value: number | null) =>
        presetOf(buildModelPartnerPolicy(withModelPartnerPolicyLimit(legacy, limit, value)) ?? {});
      for (const choice of choices) {
        expect(() => decode(withLimit(choice))).not.toThrow();
      }
      // One past either end of the range is refused, so the list is as wide as the contract and no wider.
      expect(() => decode(withLimit(Math.max(...choices) + 1))).toThrow();
      if (Math.min(...choices) > 0) expect(() => decode(withLimit(0))).toThrow();
    }
  });

  it("tells a role that is the lead's own model and options from the same model at another effort", () => {
    const gpt = createModelSelection(codex, "gpt-5.4", [{ id: "reasoningEffort", value: "high" }]);
    const atLow = { ...gpt, options: [{ id: "reasoningEffort", value: "low" }] };
    expect(modelPartnerTargetIsLead({ kind: "lead" }, null)).toBe(true);
    expect(modelPartnerTargetIsLead({ kind: "model", selection: gpt }, gpt)).toBe(true);
    expect(modelPartnerTargetIsLead({ kind: "model", selection: atLow }, gpt)).toBe(false);
    expect(
      modelPartnerTargetIsLead(
        { kind: "model", selection: createModelSelection(codex, "gpt-5.4") },
        gpt,
      ),
    ).toBe(false);
    expect(modelPartnerTargetIsLead({ kind: "model", selection: reviewer }, gpt)).toBe(false);
    expect(modelPartnerTargetIsLead({ kind: "model", selection: gpt }, null)).toBe(false);
  });
});

describe("reviewDimensions policy form", () => {
  it("omits the default dimensions, saves non-default ones, and never allows an empty selection", () => {
    const base = parseModelPartnerPolicyForm({ policy: { maxReviewRounds: 2 } });
    expect(base.reviewDimensions).toEqual(["code", "requirements"]);
    expect(buildModelPartnerPolicy(base)?.reviewDimensions).toBeUndefined();

    const withVisual = toggleModelPartnerReviewDimension(base, "visual");
    expect(withVisual.reviewDimensions).toEqual(["code", "requirements", "visual"]);
    expect(buildModelPartnerPolicy(withVisual)?.reviewDimensions).toEqual([
      "code",
      "requirements",
      "visual",
    ]);

    // Re-parsing a saved policy keeps its dimensions.
    const reparsed = parseModelPartnerPolicyForm({
      policy: buildModelPartnerPolicy(withVisual) ?? {},
    });
    expect(reparsed.reviewDimensions).toEqual(["code", "requirements", "visual"]);

    // Removing everything down to one item cannot empty the list.
    let single = toggleModelPartnerReviewDimension(withVisual, "code");
    single = toggleModelPartnerReviewDimension(single, "requirements");
    single = toggleModelPartnerReviewDimension(single, "visual"); // no-op on sole selected
    expect(single.reviewDimensions).toEqual(["visual"]);
  });
});

describe("unavailablePolicy policy form", () => {
  const fallbackModel = {
    kind: "model" as const,
    selection: { instanceId: codex, model: "gpt-5.4-coder-mini" },
  };

  it("defaults to pause with no fallback target and omits both from a saved policy", () => {
    expect(LEGACY_MODEL_PARTNER_POLICY_FORM.unavailablePolicy).toBe("pause");
    expect(LEGACY_MODEL_PARTNER_POLICY_FORM.fallbackTarget).toBeNull();
    expect(buildModelPartnerPolicy(LEGACY_MODEL_PARTNER_POLICY_FORM)).toBeUndefined();
    const explicitPause = buildModelPartnerPolicy({
      ...LEGACY_MODEL_PARTNER_POLICY_FORM,
      unavailablePolicy: "pause",
    });
    expect(explicitPause).toBeUndefined();
    expect(parseModelPartnerPolicyForm({ policy: { maxReviewRounds: 2 } })).toMatchObject({
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
  });

  it("serializes non-default policies, round-trips fallbackTarget, and drops it when not fallback", () => {
    expect(
      buildModelPartnerPolicy({ ...LEGACY_MODEL_PARTNER_POLICY_FORM, unavailablePolicy: "wait" }),
    ).toEqual({
      unavailablePolicy: "wait",
    });
    expect(
      buildModelPartnerPolicy({ ...LEGACY_MODEL_PARTNER_POLICY_FORM, unavailablePolicy: "lead" }),
    ).toEqual({
      unavailablePolicy: "lead",
    });

    const fallbackForm = parseModelPartnerPolicyForm({
      policy: { unavailablePolicy: "fallback", fallbackTarget: fallbackModel },
    });
    expect(fallbackForm.unavailablePolicy).toBe("fallback");
    expect(fallbackForm.fallbackTarget).toEqual(fallbackModel);
    const built = buildModelPartnerPolicy(fallbackForm);
    expect(built).toEqual({
      unavailablePolicy: "fallback",
      fallbackTarget: fallbackModel,
    });
    if (built === undefined) throw new Error("Expected a serialized fallback policy.");
    expect(parseModelPartnerPolicyForm({ policy: built })).toEqual(fallbackForm);

    // Switching back to pause (or any non-fallback policy) never leaves fallbackTarget behind.
    const backToPause = { ...fallbackForm, unavailablePolicy: "pause" as const };
    expect(buildModelPartnerPolicy(backToPause)).toBeUndefined();
    const switchedToWait = { ...fallbackForm, unavailablePolicy: "wait" as const };
    expect(buildModelPartnerPolicy(switchedToWait)).toEqual({ unavailablePolicy: "wait" });
  });

  it("omits fallbackTarget when fallback has none yet, and reset restores pause + null", () => {
    expect(
      buildModelPartnerPolicy({
        ...LEGACY_MODEL_PARTNER_POLICY_FORM,
        unavailablePolicy: "fallback",
        fallbackTarget: null,
      }),
    ).toEqual({ unavailablePolicy: "fallback" });

    const dirty = parseModelPartnerPolicyForm({
      policy: { unavailablePolicy: "fallback", fallbackTarget: fallbackModel, maxReviewRounds: 5 },
    });
    const reset = {
      ...dirty,
      unavailablePolicy: LEGACY_MODEL_PARTNER_POLICY_FORM.unavailablePolicy,
      fallbackTarget: LEGACY_MODEL_PARTNER_POLICY_FORM.fallbackTarget,
    };
    expect(reset.unavailablePolicy).toBe("pause");
    expect(reset.fallbackTarget).toBeNull();
    expect(buildModelPartnerPolicy(reset)).toEqual({ maxReviewRounds: 5 });
    expect(buildModelPartnerPolicy(LEGACY_MODEL_PARTNER_POLICY_FORM)).toBeUndefined();
  });
});

describe("turnPartnerStateFromSource", () => {
  const turnRun = RunId.make("run:turn");
  const waitingReview = {
    threadId: ThreadId.make("thread:review"),
    role: "review",
    status: "waiting",
    modelSelection: reviewer,
    partnerPurpose: "review" as const,
  };
  const source = (subagents: ReadonlyArray<PartnerTurnSubagent>): TurnPartnerSource => ({
    turnId: turnRun,
    subagents,
    hasCodeChanges: true,
    turnActivity: [],
    acceptance: null,
    turnRunIds: [turnRun],
    runs: [],
    fullSubagents: [],
    attempts: [],
    providerTurns: [],
  });
  type Task = Pick<PendingBackgroundWorkTask, "taskId" | "kind" | "awaited" | "runId">;
  const state = (
    subagents: ReadonlyArray<PartnerTurnSubagent>,
    pendingBackgroundTasks: ReadonlyArray<Task> = [],
  ) =>
    turnPartnerStateFromSource(source(subagents), {
      activePartner: partner,
      leadSelection: null,
      isTurnRunning: false,
      pendingBackgroundTasks,
    });
  const owed = {
    needsManualReview: true,
    canRequestManualReview: true,
    report: { startedAt: null },
  };
  const withheld = { needsManualReview: false, canRequestManualReview: false, report: null };

  it("withholds the owed review and the report while a subagent or the work it left behind runs", () => {
    // The lead implemented itself and delegated the review; its run ended to wait for it.
    const atWork: ReadonlyArray<[ReadonlyArray<PartnerTurnSubagent>, ReadonlyArray<Task>]> = [
      [[waitingReview], []],
      // Without a `runId` a task cannot be tied to another turn, so it is read as this turn's.
      [[], [{ taskId: "task:native-subagent", kind: "subagent" }]],
      [[], [{ taskId: "task:wait", kind: "command", awaited: true, runId: turnRun }]],
    ];
    for (const [subagents, tasks] of atWork) {
      const active = state(subagents, tasks);
      expect(active).toMatchObject(withheld);
      expect(turnPartnerNotice(active, null)).toBe("progress");
    }
    // A pull request watch and another turn's task hold nothing, so the turn ended without a review.
    const holdingNothing: ReadonlyArray<ReadonlyArray<Task>> = [
      [{ taskId: "pull-request-watch:github.com/a/b#12", kind: "monitor", awaited: true }],
      [{ taskId: "task:old", kind: "subagent", runId: RunId.make("run:old") }],
    ];
    for (const tasks of holdingNothing) {
      const ended = state([], tasks);
      expect(ended).toMatchObject(owed);
      expect(turnPartnerNotice(ended, null)).toBe("review");
    }
    // A review that failed ended the turn without one as well.
    expect(state([{ ...waitingReview, status: "failed" }])).toMatchObject(owed);
  });
});

describe("deriveTurnPartnerSource", () => {
  /**
   * What `sameData` can hold by content: arrays, plain objects, and primitives. It is not exported
   * from client-runtime, and it reads two native `Set`s as unequal even with the same items.
   */
  const isPlainData = (value: unknown): boolean =>
    typeof value !== "object" ||
    value === null ||
    (Array.isArray(value)
      ? value.every(isPlainData)
      : [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
        Object.values(value).every(isPlainData));

  it("derives plain data, so a re-read of equal rows stays held between tool updates", () => {
    const turnRun = RunId.make("run:turn");
    const message = MessageId.make("message:turn");
    // Only the rows `deriveTurnPartnerSource` reads; the rest of a run is not its to carry over.
    const projection = {
      ...makeThreadProjectionFixture(),
      messages: [{ id: message, role: "user", createdBy: "user" }],
      runs: [{ id: turnRun, ordinal: 1, userMessageId: message }],
    } as unknown as Parameters<typeof deriveTurnPartnerSource>[0];
    const derived = deriveTurnPartnerSource(projection);
    expect(derived?.turnRunIds).toEqual([turnRun]);
    expect(isPlainData(derived)).toBe(true);
  });
});
