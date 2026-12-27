import { describe, expect, it } from "vite-plus/test";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

import {
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  formatModelSlugName,
  getProviderOptionDescriptors,
  stripModelDisplayPrefix,
  readCustomModelEntries,
  modelPartnerBindingsEqual,
  modelSelectionOptionsToRecord,
  modelSelectionsEqual,
  pickModelSelection,
  withImplicitFastModeDefault,
  checkModelPartnerAvailability,
  isSameModelPartnerTarget,
  isSameModelPartnerTargetWithOptions,
  type ModelPartnerAvailableInstance,
  type ModelPartnerLinkedEnvironment,
  normalizePartnerModelIdentity,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("model partner identity", () => {
  const codex = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
  const sameCodexHigherEffort = createModelSelection(
    ProviderInstanceId.make("codex"),
    " gpt-5.5 ",
    [{ id: "reasoningEffort", value: "high" }],
  );
  const sonnet = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-sonnet-4-6");
  const model = (selection: ModelSelection) => ({ kind: "model", selection }) as const;

  it("compares roles by provider instance and slug, not by option choices", () => {
    expect(normalizePartnerModelIdentity(sameCodexHigherEffort)).toBe(
      normalizePartnerModelIdentity(codex),
    );
    expect(normalizePartnerModelIdentity(sonnet)).not.toBe(normalizePartnerModelIdentity(codex));
    expect(isSameModelPartnerTarget(model(codex), model(sameCodexHigherEffort), null)).toBe(true);
    expect(isSameModelPartnerTarget(model(codex), model(sonnet), codex)).toBe(false);
  });

  it("lets a lead role match only a model role that names the lead's own model here", () => {
    const lead = { kind: "lead" } as const;
    expect(isSameModelPartnerTarget(lead, lead, null)).toBe(true);
    expect(isSameModelPartnerTarget(lead, model(codex), codex)).toBe(true);
    expect(isSameModelPartnerTarget(model(codex), lead, codex)).toBe(true);
    expect(isSameModelPartnerTarget(lead, model(sonnet), codex)).toBe(false);
    expect(isSameModelPartnerTarget(lead, model(codex), null)).toBe(false);
    const remoteCodex = {
      kind: "model",
      selection: codex,
      environmentId: EnvironmentId.make("remote"),
    } as const;
    expect(isSameModelPartnerTarget(lead, remoteCodex, codex)).toBe(false);
    expect(isSameModelPartnerTarget(remoteCodex, model(codex), null)).toBe(false);
  });

  it("distinguishes reasoning options and instances when checking identical planner targets", () => {
    const lead = { kind: "lead" } as const;
    expect(
      isSameModelPartnerTargetWithOptions(model(codex), model(sameCodexHigherEffort), null),
    ).toBe(false);
    expect(isSameModelPartnerTargetWithOptions(lead, model(codex), codex)).toBe(true);
    expect(isSameModelPartnerTargetWithOptions(lead, model(sameCodexHigherEffort), codex)).toBe(
      false,
    );
    expect(
      isSameModelPartnerTargetWithOptions(
        model(codex),
        {
          kind: "model",
          selection: createModelSelection(ProviderInstanceId.make("codex-alt"), "gpt-5.5"),
        },
        codex,
      ),
    ).toBe(false);
    const sameOptionsRemote = {
      kind: "model",
      selection: codex,
      environmentId: EnvironmentId.make("remote"),
    } as const;
    expect(isSameModelPartnerTargetWithOptions(lead, sameOptionsRemote, codex)).toBe(false);
  });
});

describe("checkModelPartnerAvailability", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const sonnet = createModelSelection(claude, "claude-sonnet-4-6");
  const opus = createModelSelection(claude, "claude-opus-4-6");
  const role = (selection: ModelSelection, environmentId?: EnvironmentId) =>
    ({
      kind: "model",
      selection,
      ...(environmentId === undefined ? {} : { environmentId }),
    }) as const;
  const solo = (target: ReturnType<typeof role>) => ({ implementer: target, reviewer: null });
  const missing = (instances: ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance>) =>
    checkModelPartnerAvailability({
      partner: solo(role(sonnet)),
      availableInstances: instances,
      leadSelection: null,
    });
  const remote = EnvironmentId.make("remote");

  it("refuses an instance its project switched off, one that is not ready, and one that failed", () => {
    const of = (instance: ModelPartnerAvailableInstance) => new Map([[claude, instance]]);
    expect(missing(of({ enabled: false })).missingRoles).toEqual([
      { role: "implementer", selection: sonnet, reason: "disabled" },
    ]);
    expect(missing(of({ enabled: true, ready: false })).missingRoles?.[0]?.reason).toBe(
      "not-ready",
    );
    expect(missing(of({ enabled: true, status: "error" })).missingRoles?.[0]?.reason).toBe(
      "failed",
    );
    expect(missing(of({ enabled: true, status: "unavailable" })).missingRoles?.[0]?.reason).toBe(
      "failed",
    );
    // A warning or an unknown state is no reason to refuse a turn.
    expect(missing(of({ enabled: true, status: "warning", ready: true })).status).toBe("ready");
  });

  it("refuses every model of a catalog known to be empty, and none of one still loading", () => {
    expect(
      missing(new Map([[claude, { enabled: true, models: [], modelsKnown: true }]])).missingRoles,
    ).toEqual([{ role: "implementer", selection: sonnet, reason: "model" }]);
    expect(
      missing(new Map([[claude, { enabled: true, models: [opus.model] }]])).missingRoles,
    ).toEqual([{ role: "implementer", selection: sonnet, reason: "model" }]);
    const notLoaded = new Map<ProviderInstanceId, ModelPartnerAvailableInstance>([
      [claude, { enabled: true, models: [], modelsKnown: false }],
    ]);
    expect(missing(notLoaded).status).toBe("ready");
    expect(missing(new Map([[claude, { enabled: true }]])).status).toBe("ready");
    expect(missing(new Map()).missingRoles?.[0]?.reason).toBe("instance");
  });

  it("holds a role on a linked environment to what is known of that environment", () => {
    const partner = { implementer: role(sonnet, remote), reviewer: null };
    const check = (
      linkedEnvironments?: ReadonlyMap<EnvironmentId, ModelPartnerLinkedEnvironment>,
    ) =>
      checkModelPartnerAvailability({
        partner,
        availableInstances: new Map(),
        leadSelection: null,
        ...(linkedEnvironments === undefined ? {} : { linkedEnvironments }),
      });
    // Without link state a client cannot tell, so it leaves the call to the server.
    expect(check().missingRoles).toEqual([]);
    expect(check(new Map()).missingRoles).toEqual([
      {
        role: "implementer",
        selection: sonnet,
        environmentId: remote,
        reason: "environment-unlinked",
      },
    ]);
    expect(
      check(new Map([[remote, { connected: false, reason: "unreachable" }]])).missingRoles?.[0]
        ?.reason,
    ).toBe("environment-unreachable");
    expect(
      check(new Map([[remote, { connected: false, reason: "unchecked" }]])).missingRoles?.[0]
        ?.reason,
    ).toBe("environment-unchecked");
    // Connected without a loaded catalog is explicitly unverified, not silently verified ready.
    expect(check(new Map([[remote, { connected: true }]]))).toEqual({
      status: "unverified",
      missingRoles: [],
      unverifiedRoles: [
        {
          role: "implementer",
          selection: sonnet,
          environmentId: remote,
          reason: "remote-catalog-unverified",
        },
      ],
      sameModelWarning: false,
    });
    expect(
      check(
        new Map([
          [
            remote,
            {
              connected: true,
              instances: new Map([[claude, { enabled: true, models: [], modelsKnown: true }]]),
            },
          ],
        ]),
      ).missingRoles?.[0]?.reason,
    ).toBe("model");
    expect(
      check(
        new Map([
          [
            remote,
            {
              connected: true,
              instances: new Map([
                [claude, { enabled: true, ready: false, models: [sonnet.model] }],
              ]),
            },
          ],
        ]),
      ).missingRoles?.[0]?.reason,
    ).toBe("not-ready");
    expect(
      check(
        new Map([
          [
            remote,
            {
              connected: true,
              instances: new Map([[claude, { enabled: false, models: [sonnet.model] }]]),
            },
          ],
        ]),
      ).missingRoles?.[0]?.reason,
    ).toBe("disabled");
    expect(
      check(
        new Map([
          [
            remote,
            {
              connected: true,
              instances: new Map([
                [claude, { enabled: true, ready: true, models: [sonnet.model], modelsKnown: true }],
              ]),
            },
          ],
        ]),
      ),
    ).toEqual({
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("checks planner availability, supports role filtering, and restricts sameModelWarning to implementer vs reviewer", () => {
    const codexId = ProviderInstanceId.make("codex");
    const gpt = createModelSelection(codexId, "gpt-5.4");
    const instances = new Map<ProviderInstanceId, ModelPartnerAvailableInstance>([
      [claude, { enabled: true, models: [opus.model], modelsKnown: true }],
      [codexId, { enabled: false }],
    ]);

    const filtered = checkModelPartnerAvailability({
      partner: { planner: role(sonnet), implementer: role(gpt), reviewer: role(opus) },
      availableInstances: instances,
      leadSelection: null,
      roles: ["planner"],
    });
    expect(filtered).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "planner", selection: sonnet, reason: "model" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });

    const allChecked = checkModelPartnerAvailability({
      partner: { planner: role(sonnet), implementer: role(gpt), reviewer: role(opus) },
      availableInstances: instances,
      leadSelection: null,
    });
    expect(allChecked.missingRoles.map(({ role: r, reason }) => [r, reason])).toEqual([
      ["planner", "model"],
      ["implementer", "disabled"],
    ]);

    // Sharing a model between planner and reviewer is intentional and must not warn.
    const plannerEqualsReviewer = checkModelPartnerAvailability({
      partner: { planner: role(opus), implementer: role(sonnet), reviewer: role(opus) },
      availableInstances: new Map([
        [claude, { enabled: true, models: [opus.model, sonnet.model], modelsKnown: true }],
      ]),
      leadSelection: gpt,
    });
    expect(plannerEqualsReviewer).toEqual({
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    });

    const plannerEqualsReviewerWithLeadImplementer = checkModelPartnerAvailability({
      partner: { planner: role(opus), implementer: { kind: "lead" }, reviewer: role(opus) },
      availableInstances: new Map([
        [claude, { enabled: true, models: [opus.model], modelsKnown: true }],
      ]),
      leadSelection: gpt,
    });
    expect(plannerEqualsReviewerWithLeadImplementer.sameModelWarning).toBe(false);

    // Implementer and reviewer sharing a model still warns.
    const implEqualsReviewer = checkModelPartnerAvailability({
      partner: { planner: role(gpt), implementer: role(opus), reviewer: role(opus) },
      availableInstances: new Map([
        [claude, { enabled: true, models: [opus.model], modelsKnown: true }],
        [codexId, { enabled: true, models: [gpt.model], modelsKnown: true }],
      ]),
      leadSelection: null,
    });
    expect(implEqualsReviewer.sameModelWarning).toBe(true);
  });
});

describe("modelSelectionOptionsToRecord", () => {
  it("converts option arrays into MCP object maps and preserves first-entry precedence", () => {
    expect(modelSelectionOptionsToRecord(undefined)).toBeUndefined();
    expect(modelSelectionOptionsToRecord([])).toBeUndefined();
    expect(
      modelSelectionOptionsToRecord([
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
        { id: "effort", value: "low" },
      ]),
    ).toEqual({ effort: "high", fastMode: true });
  });
});

describe("modelPartnerBindingsEqual", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const opus = createModelSelection(claude, "claude-opus-4-6");
  const base = {
    presetId: null,
    name: "Team",
    implementer: { kind: "lead" as const },
    reviewer: { kind: "model" as const, selection: opus },
    reviewTrigger: "on-code-change" as const,
    maxFixRounds: 1,
  };

  it("treats omitted planner and implementationPolicy as equal to their defaults", () => {
    expect(
      modelPartnerBindingsEqual(base, {
        ...base,
        planner: { kind: "lead" },
        implementationPolicy: "smart",
      }),
    ).toBe(true);
    expect(
      modelPartnerBindingsEqual(base, {
        ...base,
        planner: { kind: "model", selection: opus },
      }),
    ).toBe(false);
    expect(
      modelPartnerBindingsEqual(base, {
        ...base,
        implementationPolicy: "always",
      }),
    ).toBe(false);
  });

  it("compares policy fields by resolved values so omitted defaults match explicit defaults", () => {
    expect(modelPartnerBindingsEqual(base, { ...base, policy: {} })).toBe(true);
    expect(
      modelPartnerBindingsEqual({ ...base, policy: { executionPreference: "balanced" } }, base),
    ).toBe(true);
    expect(modelPartnerBindingsEqual(base, { ...base, policy: { maxReviewRounds: 4 } })).toBe(
      false,
    );
    expect(
      modelPartnerBindingsEqual(
        { ...base, policy: { maxLeadFixRounds: 2 } },
        { ...base, policy: { maxLeadFixRounds: 1 } },
      ),
    ).toBe(false);
    expect(
      modelPartnerBindingsEqual(
        { ...base, policy: { reviewDimensions: ["code", "visual"] } },
        { ...base, policy: { reviewDimensions: ["code"] } },
      ),
    ).toBe(false);
  });
});

describe("formatModelSlugName", () => {
  it("drops routing and account prefixes and keeps only the model name", () => {
    expect(formatModelSlugName("remote-magpie/codex/gpt-6.3-astra")).toBe("GPT-6.3-Astra");
    expect(formatModelSlugName("account:bigmodel-individual-coding-plan\\GLM-5.4")).toBe("GLM-5.4");
    expect(formatModelSlugName("openrouter/anthropic/claude-opus-4-6")).toBe("Claude Opus 4.6");
    expect(formatModelSlugName("gpt-5.4")).toBe("GPT-5.4");
    expect(formatModelSlugName("provider/")).toBe("provider/");
  });
});

describe("stripModelDisplayPrefix", () => {
  it("strips account qualifiers, route suffixes, and slash prefixes while preserving plain names", () => {
    expect(stripModelDisplayPrefix("BigModel Individual Coding Plan › GLM-5.4")).toBe("GLM-5.4");
    expect(stripModelDisplayPrefix("6.3 Astra · Remote magpie › ChatGPT")).toBe("6.3 Astra");
    expect(stripModelDisplayPrefix("up/codex/gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(stripModelDisplayPrefix("account:bigmodel-individual-coding-plan\\GLM-5.4")).toBe(
      "GLM-5.4",
    );
    expect(stripModelDisplayPrefix("Local Codex 5.4")).toBe("Local Codex 5.4");
    expect(stripModelDisplayPrefix("provider/")).toBe("provider/");
    expect(stripModelDisplayPrefix("Plan › ")).toBe("Plan ›");
  });
});
