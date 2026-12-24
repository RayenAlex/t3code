import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type ModelPartnerPreset, ModelPartnerPresetId } from "@t3tools/contracts/modelPartner";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import {
  clearProjectSettingsOverrides,
  hasProjectSettingsOverrides,
  resolveNewThreadEnvMode,
  resolveProjectSettings,
  resolveSendEnvMode,
  resolveWorktreeCleanup,
  resolveDefaultModelPartnerId,
  resolveEffectiveModelPartnerPreset,
  resolveProjectMemoryMode,
  resolveUserMemoryMode,
} from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

describe("resolveSendEnvMode", () => {
  // regression: #21404 non-git projects send from the current checkout, git repos keep their mode
  it.each(["worktree"] as const)("uses local for non-git projects requesting %s", (mode) => {
    expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false })).toBe("local");
  });

  it.each(["worktree"] as const)("preserves %s for git repositories", (mode) => {
    expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: true })).toBe(mode);
    expect(
      resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false, tracksGitRepositories: true }),
    ).toBe(mode);
  });
});

describe("resolveProjectSettings", () => {
  it("applies overrides per key and reports their source", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultAutoPull: true,
      sidebarAutoSettleAfterDays: 3,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, sidebarAutoSettleAfterDays: null },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultAutoPull).toBe(false);
    expect(resolved.settings.sidebarAutoSettleAfterDays).toBeNull();
    expect(resolved.settings.defaultThreadEnvMode).toBe(settings.defaultThreadEnvMode);
    expect(resolved.sources.defaultAutoPull).toBe("project");
    expect(resolved.sources.sidebarAutoSettleAfterDays).toBe("project");
    expect(resolved.sources.defaultThreadEnvMode).toBe("environment");
    expect(resolveProjectSettings(settings, otherProjectId).settings.defaultAutoPull).toBe(true);
  });

  it("honours the aggregate's own fields only until the server has folded them", () => {
    const aggregateModel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
    const project = {
      defaultModelSelection: aggregateModel,
      defaultThreadEnvMode: "local" as const,
    };
    const unfolded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: false },
      projectId,
      project,
    );
    expect(unfolded.settings.defaultModelSelection).toEqual(aggregateModel);
    expect(unfolded.settings.defaultThreadEnvMode).toBe("local");
    expect(unfolded.sources.defaultModelSelection).toBe("project");
    const overridden = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsFolded: false,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      },
      projectId,
      project,
    );
    expect(overridden.settings.defaultThreadEnvMode).toBe("worktree");
    const folded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: true },
      projectId,
      project,
    );
    expect(folded.settings.defaultModelSelection).toBeNull();
    expect(folded.sources.defaultModelSelection).toBe("environment");
  });

  it("keeps the environment default model when the override's provider is disabled", () => {
    const envSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-mini");
    const disabledSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), "opus");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlWriterModelSelection: envSelection,
      reviewGuideModelSelection: envSelection,
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: disabledSelection,
          sourceControlWriterModelSelection: disabledSelection,
          reviewGuideModelSelection: disabledSelection,
        },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultModelSelection).toBeNull();
    expect(resolved.sources.defaultModelSelection).toBe("environment");
    expect(resolved.settings.sourceControlWriterModelSelection).toEqual(envSelection);
    expect(resolved.sources.sourceControlWriterModelSelection).toBe("environment");
    expect(resolved.settings.reviewGuideModelSelection).toEqual(envSelection);
    expect(resolved.sources.reviewGuideModelSelection).toBe("environment");
  });

  // regression: #17556 a hidden project default silently became the catalog's first model
  it.each([
    ["hidden", ["gpt-5.6-terra", "gpt-5.6-sol"], [], "gpt-6.1-sol", "environment"],
    ["visible", ["gpt-5.6-terra"], [], "gpt-5.6-sol", "project"],
  ] as const)(
    "resolves a %s project default model against the environment default",
    (_visibility, hiddenModels, customModels, expectedModel, expectedSource) => {
      const codex = ProviderInstanceId.make("codex");
      const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        defaultModelSelection: createModelSelection(codex, "gpt-6.1-sol"),
        providerInstances: {
          [codex]: { driver: ProviderDriverKind.make("codex"), config: { customModels } },
        },
        providerModelPreferences: { [codex]: { hiddenModels, modelOrder: [] } },
        projectSettingsOverrides: {
          [projectId]: { defaultModelSelection: createModelSelection(codex, "gpt-5.6-sol") },
        },
      });
      const resolved = resolveProjectSettings(settings, projectId);
      expect(resolved.settings.defaultModelSelection?.model).toBe(expectedModel);
      expect(resolved.sources.defaultModelSelection).toBe(expectedSource);
      expect(resolved.overrides.defaultModelSelection?.model).toBe("gpt-5.6-sol");
    },
  );

  it("moves text generation off an instance the project turned off", () => {
    const codex = ProviderInstanceId.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(codex, "gpt-5"),
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codex]: { enabled: false } } },
      },
    };
    expect(
      resolveProjectSettings(settings, projectId).settings.textGenerationModelSelection.instanceId,
    ).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      resolveProjectSettings(settings, otherProjectId).settings.textGenerationModelSelection,
    ).toEqual(settings.textGenerationModelSelection);
  });
});

describe("resolveProjectSettings with a t3.json", () => {
  it("walks project override, environment value, file, then built-in for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "local" } },
      },
      projectId,
      null,
      file,
    );
    expect(fromOverride.settings.defaultThreadEnvMode).toBe("local");
    expect(fromOverride.sources.defaultThreadEnvMode).toBe("project");

    const fromEnvironment = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" },
      projectId,
      null,
      file,
    );
    expect(fromEnvironment.settings.defaultThreadEnvMode).toBe("local");
    expect(fromEnvironment.sources.defaultThreadEnvMode).toBe("environment");

    const fromFile = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file);
    expect(fromFile.settings.defaultThreadEnvMode).toBe("worktree");
    expect(fromFile.sources.defaultThreadEnvMode).toBe("t3.json");

    const builtIn = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, null);
    expect(builtIn.settings.defaultThreadEnvMode).toBe("local");
    expect(builtIn.sources.defaultThreadEnvMode).toBe("environment");
    const nullOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: null } as never },
      },
      projectId,
      null,
      file,
    );
    expect(nullOverride.settings.defaultThreadEnvMode).toBe("worktree");
    expect(nullOverride.sources.defaultThreadEnvMode).toBe("t3.json");
    expect(
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, {}).sources
        .defaultThreadEnvMode,
    ).toBe("environment");
  });
});

describe("resolveNewThreadEnvMode", () => {
  const worktreeEnvironment = resolveProjectSettings(
    { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    projectId,
    null,
    null,
  );
  const newProject = {
    projectSettings: worktreeEnvironment,
    workspaceRoot: "/data/projects/pinball-stats",
    newProjectsRoot: "/data/projects/",
    projectHasThreads: false,
  };

  it("starts a new project's first thread in its checkout", () => {
    expect(resolveNewThreadEnvMode(newProject)).toBe("local");
    expect(
      resolveNewThreadEnvMode({
        ...newProject,
        workspaceRoot: "C:\\Data\\Projects\\Pinball-Stats",
        newProjectsRoot: "c:/data/projects",
      }),
    ).toBe("local");
  });

  it("keeps the configured default once the project has a thread or is not a new project", () => {
    expect(resolveNewThreadEnvMode({ ...newProject, projectHasThreads: true })).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects" })).toBe(
      "worktree",
    );
    expect(
      resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects/a/nested" }),
    ).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects-old/a" })).toBe(
      "worktree",
    );
    expect(resolveNewThreadEnvMode({ ...newProject, newProjectsRoot: undefined })).toBe("worktree");
  });
});

describe("projectSettingsOverrides patches", () => {
  it("replaces a project's entry, removes it with null, and drops empty entries", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultAutoPull: false },
      },
    });
    expect(hasProjectSettingsOverrides(first)).toBe(true);
    const replaced = applyServerSettingsPatch(first, {
      projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
    });
    expect(replaced.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
    });
    expect(replaced.projectSettingsOverrides[otherProjectId]).toEqual({ defaultAutoPull: false });
    const emptied = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(emptied.projectSettingsOverrides[projectId]).toBeUndefined();
    const removed = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: null },
    });
    expect(removed.projectSettingsOverrides).toEqual({
      [otherProjectId]: { defaultAutoPull: false },
    });
    expect(hasProjectSettingsOverrides(DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it("derives the legacy per-key maps from the generic record", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultProjectScripts: [] },
      },
    });
    expect(settings.projectAutoPullOverrides).toEqual({ [projectId]: true });
    expect(settings.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
    expect(settings.projectScriptOverrides).toEqual({ [otherProjectId]: [] });
  });

  it("translates legacy per-key patches into the generic record", () => {
    const written = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectAutoPullOverrides: { [projectId]: true },
      projectAgentBrowserAccessOverrides: { [projectId]: false, [otherProjectId]: true },
    });
    expect(written.projectSettingsOverrides).toEqual({
      [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
      [otherProjectId]: { enableAgentBrowserAccess: true },
    });
    const cleared = applyServerSettingsPatch(written, {
      projectAgentBrowserAccessOverrides: { [projectId]: null, [otherProjectId]: null },
    });
    expect(cleared.projectSettingsOverrides).toEqual({ [projectId]: { defaultAutoPull: true } });
  });
});

describe("resolveWorktreeCleanup", () => {
  it("inherits machine rules, disables one project and keeps custom rules isolated", () => {
    const machine = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: {
        worktreeAfterDays: 8,
        worktreeSettledAfterDays: 2,
        worktreeKeepWhen: "any-local-files",
        worktreeOnDelete: true,
        logsAfterDays: 3,
      },
    });
    const inherited = resolveWorktreeCleanup(machine, projectId);
    expect(inherited).toMatchObject({
      worktreeSettledAfterDays: 2,
      worktreeKeepWhen: "any-local-files",
    });
    const off = applyServerSettingsPatch(machine, {
      projectSettingsOverrides: {
        [projectId]: { worktreeCleanup: { mode: "off" } },
      },
    });
    expect(resolveWorktreeCleanup(off, projectId)).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "any-local-files",
    });
    expect(resolveWorktreeCleanup(off, otherProjectId)).toEqual(inherited);
    const custom = applyServerSettingsPatch(off, {
      projectSettingsOverrides: {
        [projectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: { ...inherited, worktreeAfterDays: 15, worktreeSettledAfterDays: 0 },
          },
        },
      },
    });
    expect(resolveWorktreeCleanup(custom, projectId).worktreeAfterDays).toBe(15);
    expect(resolveWorktreeCleanup(custom, projectId).worktreeSettledAfterDays).toBe(0);
    expect(resolveWorktreeCleanup(custom, otherProjectId)).toEqual(inherited);
    expect(custom.storageCleanup.logsAfterDays).toBe(3);
    const reset = applyServerSettingsPatch(custom, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(custom, projectId, ["worktreeCleanup"]),
      },
    });
    expect(resolveWorktreeCleanup(reset, projectId)).toEqual(inherited);
  });
  it("completes partial machine custom rules and preserves them across edits", () => {
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: { worktreeAfterDays: 8, worktreeSettledAfterDays: 0, worktreeOnDelete: true },
    });
    const custom = applyServerSettingsPatch(initial, {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnMerge: true } },
    });
    const edited = applyServerSettingsPatch(custom, {
      worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 15 } },
    });
    expect(resolveWorktreeCleanup(edited, null)).toEqual({
      worktreeAfterDays: 15,
      worktreeSettledAfterDays: 0,
      worktreeOnDelete: true,
      worktreeOnMerge: true,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
    });
    expect(
      resolveWorktreeCleanup(applyServerSettingsPatch(edited, { worktreeCleanup: null }), null)
        .worktreeAfterDays,
    ).toBe(8);
  });
});

describe("resolveProjectMemoryMode", () => {
  it("distinguishes built-in default auto, inherited environment mode, and explicit project off", () => {
    // Default: environment auto, no project override.
    expect(
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId).settings.projectMemoryMode,
    ).toBe("auto");
    expect(resolveProjectMemoryMode(DEFAULT_SERVER_SETTINGS, projectId)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });

    // Inherit: environment set to non-default mode, no project override.
    const envReadOnly = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectMemoryMode: "read-only",
    });
    expect(resolveProjectSettings(envReadOnly, projectId).settings.projectMemoryMode).toBe(
      "read-only",
    );
    expect(resolveProjectSettings(envReadOnly, projectId).sources.projectMemoryMode).toBe(
      "environment",
    );
    expect(resolveProjectMemoryMode(envReadOnly, projectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });

    // Explicit off: overrides an active environment mode only for that project.
    const explicitOff = applyServerSettingsPatch(envReadOnly, {
      projectSettingsOverrides: {
        [projectId]: { projectMemoryMode: "off" },
      },
    });
    expect(resolveProjectSettings(explicitOff, projectId).settings.projectMemoryMode).toBe("off");
    expect(resolveProjectSettings(explicitOff, projectId).sources.projectMemoryMode).toBe(
      "project",
    );
    expect(resolveProjectMemoryMode(explicitOff, projectId)).toEqual({
      mode: "off",
      source: "project",
      origin: "project",
      explicitOff: true,
    });
    expect(resolveProjectMemoryMode(explicitOff, otherProjectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });

    // Explicit off survives when environment starts at default auto and later flips to read-only.
    const pinnedOffOnDefaultEnv = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { projectMemoryMode: "off" },
      },
    });
    expect(resolveProjectMemoryMode(pinnedOffOnDefaultEnv, projectId)).toEqual({
      mode: "off",
      source: "project",
      origin: "project",
      explicitOff: true,
    });
    const afterEnvEnabled = applyServerSettingsPatch(pinnedOffOnDefaultEnv, {
      projectMemoryMode: "read-only",
    });
    expect(resolveProjectMemoryMode(afterEnvEnabled, projectId)).toEqual({
      mode: "off",
      source: "project",
      origin: "project",
      explicitOff: true,
    });
    expect(resolveProjectMemoryMode(afterEnvEnabled, otherProjectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });

    // Clearing the project override restores inheritance.
    const cleared = applyServerSettingsPatch(afterEnvEnabled, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(afterEnvEnabled, projectId, [
          "projectMemoryMode",
        ]),
      },
    });
    expect(resolveProjectMemoryMode(cleared, projectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });
  });

  it("falls back to environment inheritance if a raw null override reaches resolution", () => {
    const malformed = {
      ...DEFAULT_SERVER_SETTINGS,
      projectMemoryMode: "read-only" as const,
      projectSettingsOverrides: {
        [projectId]: { projectMemoryMode: null } as never,
      },
    };
    const resolved = resolveProjectSettings(malformed, projectId);
    expect(resolved.settings.projectMemoryMode).toBe("read-only");
    expect(resolved.sources.projectMemoryMode).toBe("environment");
    expect(resolveProjectMemoryMode(malformed, projectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });
  });
});

describe("resolveUserMemoryMode", () => {
  it("resolves environment defaults, per-project overrides, null fallback, and override clearing", () => {
    expect(resolveUserMemoryMode(DEFAULT_SERVER_SETTINGS, projectId)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });
    expect(resolveUserMemoryMode(DEFAULT_SERVER_SETTINGS, null)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });

    const projectOff = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { userMemoryMode: "off" },
      },
    });
    expect(resolveProjectSettings(projectOff, projectId).settings.userMemoryMode).toBe("off");
    expect(resolveProjectSettings(projectOff, projectId).sources.userMemoryMode).toBe("project");
    expect(resolveUserMemoryMode(projectOff, projectId)).toEqual({
      mode: "off",
      source: "project",
      origin: "project",
      explicitOff: true,
    });
    expect(resolveUserMemoryMode(projectOff, otherProjectId)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });
    expect(resolveUserMemoryMode(projectOff, null)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });

    const cleared = applyServerSettingsPatch(projectOff, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(projectOff, projectId, ["userMemoryMode"]),
      },
    });
    expect(resolveUserMemoryMode(cleared, projectId)).toEqual({
      mode: "auto",
      source: "environment",
      origin: "default",
      explicitOff: false,
    });

    const malformed = {
      ...DEFAULT_SERVER_SETTINGS,
      userMemoryMode: "read-only" as const,
      projectSettingsOverrides: {
        [projectId]: { userMemoryMode: null } as never,
      },
    };
    expect(resolveUserMemoryMode(malformed, projectId)).toEqual({
      mode: "read-only",
      source: "environment",
      origin: "inherit",
      explicitOff: false,
    });
  });
});

describe("model partner defaults", () => {
  const nightShift = {
    id: ModelPartnerPresetId.make("night-shift"),
    name: "Night shift",
    implementer: { kind: "lead" },
    reviewer: {
      kind: "model",
      selection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5"),
    },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
  } satisfies ModelPartnerPreset;

  it("keeps a project's null as solo where an absent key inherits the environment's partner", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      modelPartners: [nightShift],
      defaultModelPartnerId: nightShift.id,
      projectSettingsOverrides: {
        [projectId]: { defaultModelPartnerId: null },
      },
    });
    const solo = resolveProjectSettings(settings, projectId);
    expect(solo.settings.defaultModelPartnerId).toBeNull();
    expect(solo.sources.defaultModelPartnerId).toBe("project");
    const inherited = resolveProjectSettings(settings, otherProjectId);
    expect(inherited.settings.defaultModelPartnerId).toBe(nightShift.id);
    expect(inherited.sources.defaultModelPartnerId).toBe("environment");
    expect(resolveProjectSettings(settings, null).sources.defaultModelPartnerId).toBe(
      "environment",
    );
  });

  it("resolves the preset a new thread starts with, and none once the pick is gone", () => {
    const presets = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      modelPartners: [nightShift],
    });
    expect(resolveEffectiveModelPartnerPreset(presets, projectId)).toBeNull();
    const projectPick = applyServerSettingsPatch(presets, {
      projectSettingsOverrides: { [projectId]: { defaultModelPartnerId: nightShift.id } },
    });
    expect(resolveEffectiveModelPartnerPreset(projectPick, projectId)).toBe(nightShift);
    expect(resolveDefaultModelPartnerId(projectPick, otherProjectId)).toBeNull();
    const environmentPick = applyServerSettingsPatch(projectPick, {
      defaultModelPartnerId: nightShift.id,
    });
    expect(resolveEffectiveModelPartnerPreset(environmentPick, otherProjectId)).toBe(nightShift);
    const cleared = applyServerSettingsPatch(environmentPick, { modelPartners: [] });
    expect(resolveEffectiveModelPartnerPreset(cleared, projectId)).toBeNull();
    expect(resolveDefaultModelPartnerId(cleared, otherProjectId)).toBeNull();
  });

  it("replaces the preset list whole so clearing it sticks", () => {
    const presets = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      modelPartners: [nightShift],
      defaultModelPartnerId: nightShift.id,
    });
    const cleared = applyServerSettingsPatch(presets, {
      modelPartners: [],
      defaultModelPartnerId: null,
    });
    expect(cleared.modelPartners).toEqual([]);
    expect(cleared.defaultModelPartnerId).toBeNull();
    expect(applyServerSettingsPatch(cleared, {}).modelPartners).toEqual([]);
  });
});
