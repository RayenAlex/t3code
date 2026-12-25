import { buildModelPartnerInstancesFromProviders } from "@t3tools/client-runtime/state/models";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerPreset,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  createModelPartnerChangeTracker,
  type ModelPartnerCatalog,
  modelPartnerAvailability,
  modelPartnerEnvironmentIds,
  modelPartnerMissingModels,
  modelPartnerQuickPickIsActive,
  modelPartnerQuickPicks,
  modelPartnerSummary,
  type PartnerEnvironmentState,
  threadCanRunModelPartner,
} from "./modelPartner.logic.ts";

const lead = { kind: "lead" } as const;

function preset(id: string, lastUsedAt?: string): ModelPartnerPreset {
  return {
    id: ModelPartnerPresetId.make(id),
    name: id,
    implementer: lead,
    reviewer: null,
    reviewTrigger: "manual",
    maxFixRounds: 0,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
  };
}

const presets = [
  preset("alpha"),
  preset("bravo", "2026-01-02T00:00:00.000Z"),
  preset("charlie", "2026-01-03T00:00:00.000Z"),
  preset("delta", "2026-01-04T00:00:00.000Z"),
];
const binding = (presetId: string | null, name: string): ThreadModelPartnerBinding => ({
  presetId: presetId === null ? null : ModelPartnerPresetId.make(presetId),
  name,
  implementer: lead,
  reviewer: null,
  reviewTrigger: "manual",
  maxFixRounds: 0,
});

describe("modelPartnerQuickPicks", () => {
  it("offers the three most recently used presets", () => {
    expect(
      modelPartnerQuickPicks(presets, null, null).map((pick) =>
        pick.kind === "preset" ? pick.preset.id : pick.binding.name,
      ),
    ).toEqual(["delta", "charlie", "bravo"]);
  });

  it("keeps a partner in use that is not among them, so the thread can be cleared to solo", () => {
    const active = binding("alpha", "Alpha");
    const picks = modelPartnerQuickPicks(presets, null, active);

    expect(picks.at(-1)).toEqual({ kind: "binding", binding: active });
    expect(picks.map((pick) => modelPartnerQuickPickIsActive(pick, active))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("does not repeat a partner in use that is already listed", () => {
    // A thread holds the preset as it was bound, name included.
    const active = binding("charlie", "charlie");

    expect(modelPartnerQuickPicks(presets, null, active)).toHaveLength(3);
    expect(
      modelPartnerQuickPicks(presets, null, active).map((pick) =>
        modelPartnerQuickPickIsActive(pick, active),
      ),
    ).toEqual([false, true, false]);
  });
});

describe("threadCanRunModelPartner", () => {
  const own = { lineage: { relationshipToParent: null } };

  it("offers a partner on a draft and on a thread a person drives", () => {
    expect(threadCanRunModelPartner(null)).toBe(true);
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
    // A shell leaves the workflow origin out as null.
    expect(threadCanRunModelPartner({ ...own, workflowRun: null })).toBe(true);
  });
});

const claude = ProviderInstanceId.make("claudeAgent");
const project = ProjectId.make("project:acme");
const opusSelection = { instanceId: claude, model: "claude-opus-4-6" };
const opus = { kind: "model", selection: opusSelection } as const;

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: claude,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      { slug: opusSelection.model, name: opusSelection.model, isCustom: false, capabilities: {} },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const catalogOf = (providers: ReadonlyArray<ServerProvider>): ModelPartnerCatalog => ({
  providers,
  modelOptions: [],
});

const available = (input: {
  readonly partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer">;
  readonly catalog?: ModelPartnerCatalog | null;
  /** Undefined reads the environment's settings without any project override. */
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS | null;
  readonly environmentState?: (environmentId: EnvironmentId) => PartnerEnvironmentState;
}) =>
  modelPartnerAvailability({
    partner: input.partner,
    catalog: input.catalog === undefined ? catalogOf([provider()]) : input.catalog,
    leadSelection: null,
    settings: input.settings === undefined ? DEFAULT_SERVER_SETTINGS : input.settings,
    projectId: project,
    ...(input.environmentState === undefined ? {} : { environmentState: input.environmentState }),
  });

describe("modelPartnerAvailability", () => {
  const reviewed = { implementer: lead, reviewer: opus };

  it("reads a provider the thread's project switched off as off, though the server still lists it on", () => {
    const claudeOff = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [project]: { providerInstances: { [claude]: { enabled: false } } },
      },
    };
    expect(available({ partner: reviewed })).toEqual({
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    expect(available({ partner: reviewed, settings: claudeOff })).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: opus.selection, reason: "disabled" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("refuses a model its provider's catalog does not list, an empty catalog included", () => {
    expect(
      available({ partner: reviewed, catalog: catalogOf([provider({ models: [] })]) }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: opus.selection, reason: "model" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    // A catalog still on its way says nothing yet.
    const loading = catalogOf([provider({ models: [], modelsPending: true })]);
    expect(available({ partner: reviewed, catalog: loading }).status).toBe("ready");

    // Mixed remote states: an unknown environment must not hide a disconnected one.
    const unknownEnv = EnvironmentId.make("environment:unknown");
    const offlineEnv = EnvironmentId.make("environment:offline");
    const mixed = {
      implementer: { ...opus, environmentId: unknownEnv },
      reviewer: { ...opus, environmentId: offlineEnv },
    };
    expect(
      available({
        partner: mixed,
        environmentState: (id) => (id === offlineEnv ? "disconnected" : "unknown"),
      }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [
        {
          role: "reviewer",
          selection: opus.selection,
          environmentId: offlineEnv,
          reason: "environment-unreachable",
        },
      ],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("reads a signed-out or uninstalled provider as not ready", () => {
    const signedOut = catalogOf([provider({ auth: { status: "unauthenticated" } })]);
    expect(available({ partner: reviewed, catalog: signedOut }).missingRoles[0]?.reason).toBe(
      "not-ready",
    );
    const notInstalled = catalogOf([provider({ installed: false })]);
    expect(available({ partner: reviewed, catalog: notInstalled }).missingRoles[0]?.reason).toBe(
      "not-ready",
    );
  });

  it("flags a role on a linked environment this client sees disconnected or with a bad remote catalog", () => {
    const laptop = EnvironmentId.make("environment:laptop");
    const partner = { implementer: lead, reviewer: { ...opus, environmentId: laptop } };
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
    expect(
      available({
        partner,
        environmentState: () => ({
          status: "connected",
          instances: buildModelPartnerInstancesFromProviders([
            provider({ auth: { status: "unauthenticated" } }),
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
          instances: buildModelPartnerInstancesFromProviders([provider()]),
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
    // One it does not have is left to the server, which holds the links.
    expect(available({ partner, environmentState: () => "unknown" }).status).toBe("ready");
  });
});

describe("modelPartnerQuickPicks with a preset edited since the thread bound it", () => {
  const bound = binding("alpha", "alpha");

  it("shows what the thread runs apart from the edited preset, and leaves the preset unticked", () => {
    const edited: ModelPartnerPreset = {
      ...preset("alpha"),
      reviewer: { kind: "model", selection: opusSelection },
    };
    const picks = modelPartnerQuickPicks([edited], null, bound);
    expect(picks.map((pick) => (pick.kind === "preset" ? pick.preset.id : pick.binding))).toEqual([
      "alpha",
      bound,
    ]);
    expect(picks.map((pick) => modelPartnerQuickPickIsActive(pick, bound))).toEqual([false, true]);
  });
});

describe("createModelPartnerChangeTracker", () => {
  const target = {
    environmentId: EnvironmentId.make("environment:toggle"),
    threadId: ThreadId.make("thread:toggle"),
  };
  const solo: ThreadModelPartnerBinding | null = null;
  const active = binding("bravo", "Bravo");

  it("keeps a quick switch back to solo while the first pick is still on its way", () => {
    const tracker = createModelPartnerChangeTracker();
    const answerPick = tracker.begin(target, active, tracker.desired(target, solo));
    expect(tracker.desired(target, solo)).toBe(active);
    // So solo is a change to send, not the no-op the shell would make it.
    const answerSolo = tracker.begin(target, solo, solo);
    expect(tracker.desired(target, solo)).toBe(solo);
    answerPick(true);
    expect(tracker.desired(target, active)).toBe(solo);
    answerSolo(true);
    expect(tracker.desired(target, solo)).toBe(solo);
  });

  it("lets a pick that failed be asked for again", () => {
    const tracker = createModelPartnerChangeTracker();
    tracker.begin(target, active, tracker.desired(target, solo))(false);
    expect(tracker.desired(target, solo)).toBe(solo);
  });
});

describe("Model Partner v2 planner, effort, and remote catalog parity", () => {
  it("tracks planner environments, missing planner labels, and effort suffixes in summaries", () => {
    const plannerEnv = EnvironmentId.make("environment:planner");
    const opusHigh = {
      instanceId: claude,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    };
    const partnerWithPlanner = {
      planner: { kind: "model" as const, selection: opusHigh, environmentId: plannerEnv },
      implementer: lead,
      reviewer: opus,
    };
    expect(modelPartnerEnvironmentIds(partnerWithPlanner)).toEqual([plannerEnv]);
    const cat = catalogOf([provider()]);
    expect(modelPartnerSummary(partnerWithPlanner, cat, mSource)).toBe(
      "Claude Opus 4.6 (High) · Lead → Claude Opus 4.6",
    );
    expect(
      modelPartnerMissingModels(
        {
          status: "unavailable",
          missingRoles: [{ role: "planner", selection: opusHigh, reason: "disabled" }],
          unverifiedRoles: [],
          sameModelWarning: false,
        },
        cat,
        "en",
        mSource,
      ),
    ).toBe("planner (Claude Opus 4.6 (High))");
  });

  it("formats unavailable warning details for a remote disabled role while keeping status non-blocking", () => {
    const remoteEnv = EnvironmentId.make("environment:remote");
    const partnerWithRemoteReviewer = {
      implementer: lead,
      reviewer: { kind: "model" as const, selection: opusSelection, environmentId: remoteEnv },
    };
    const result = available({
      partner: partnerWithRemoteReviewer,
      environmentState: () => ({
        status: "connected",
        instances: buildModelPartnerInstancesFromProviders([provider({ enabled: false })]),
      }),
    });
    expect(result.status).toBe("unavailable");
    expect(modelPartnerMissingModels(result, catalogOf([provider()]), "en", mSource)).toBe(
      "reviewer (Claude Opus 4.6)",
    );
  });

  it("isolates remote model labels from local catalog effort descriptors on same-name models", () => {
    const remoteEnv = EnvironmentId.make("environment:remote-effort");
    const opusHigh = {
      instanceId: claude,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    };
    const customCatalog: ModelPartnerCatalog = {
      providers: [
        provider({
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Local Opus",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    type: "select",
                    label: "Effort",
                    role: "reasoning",
                    options: [{ id: "high", label: "Local Intense" }],
                  },
                ],
              },
            },
          ],
        }),
      ],
      modelOptions: [],
    };
    expect(
      modelPartnerSummary(
        {
          implementer: { kind: "model", selection: opusHigh, environmentId: remoteEnv },
          reviewer: { kind: "model", selection: opusHigh },
        },
        customCatalog,
        mSource,
      ),
    ).toBe("Claude Opus 4.6 (High) → Claude Opus 4.6 (Local Intense)");
    expect(
      modelPartnerMissingModels(
        {
          status: "unavailable",
          missingRoles: [
            {
              role: "implementer",
              selection: opusHigh,
              environmentId: remoteEnv,
              reason: "environment-unreachable",
            },
          ],
          unverifiedRoles: [],
          sameModelWarning: false,
        },
        customCatalog,
        "en",
        mSource,
      ),
    ).toBe("implementer (Claude Opus 4.6 (High))");
  });
});
