import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  commonModelPartnerPresets,
  createModelPartnerChangeTracker,
  isModelPartnerPresetActive,
  type ModelPartnerCatalog,
  modelPartnerAvailability,
  modelPartnerSendBlock,
  partnerSlashCommandOfPrompt,
  resolveDraftModelPartner,
  resolvePartnerSlashAction,
  threadCanRunModelPartner,
} from "./modelPartner.logic";

const lead = { kind: "lead" } as const;
const claude = ProviderInstanceId.make("claudeAgent");
const reviewer: ModelSelection = { instanceId: claude, model: "claude-opus-4-6" };
const unavailable = {
  status: "unavailable",
  missingRoles: [{ role: "reviewer", selection: reviewer }],
  sameModelWarning: false,
} as const;
const ready = { status: "ready", missingRoles: [], sameModelWarning: false } as const;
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

describe("modelPartnerSendBlock", () => {
  it("refuses a send while the partner names a model that is off, instead of running on another", () => {
    expect(
      modelPartnerSendBlock({
        enabled: true,
        partner,
        availability: unavailable,
        interactionMode: "default",
      }),
    ).toBe(unavailable);
  });

  it("lets the send through in plan mode, without a partner, with one that is ready, or where no partner can be picked", () => {
    const blocked = modelPartnerSendBlock({
      enabled: true,
      partner,
      availability: unavailable,
      interactionMode: "plan",
    });
    expect(blocked).toBeNull();
    expect(
      modelPartnerSendBlock({
        enabled: true,
        partner: null,
        availability: unavailable,
        interactionMode: "default",
      }),
    ).toBeNull();
    expect(
      modelPartnerSendBlock({
        enabled: true,
        partner,
        availability: ready,
        interactionMode: "default",
      }),
    ).toBeNull();
    expect(
      modelPartnerSendBlock({
        enabled: false,
        partner,
        availability: unavailable,
        interactionMode: "default",
      }),
    ).toBeNull();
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
    environmentState?: (environmentId: EnvironmentId) => "connected" | "disconnected" | "unknown";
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
      sameModelWarning: false,
    });
    expect(available({ partner: reviewed, settings: withProjectClaudeOff })).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: opus.selection, reason: "disabled" }],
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

  it("flags a role on a linked environment this client sees disconnected", () => {
    const laptop = EnvironmentId.make("environment:laptop");
    const partner = { implementer: lead, reviewer: { ...opus, environmentId: laptop } };
    expect(available({ partner, environmentState: () => "connected" }).status).toBe("ready");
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
