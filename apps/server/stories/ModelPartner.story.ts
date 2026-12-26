import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  toThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const opusModel = "claude-opus-4-6";
const preset: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("reviewer"),
  name: "Lead → Partner",
  implementer: { kind: "lead" },
  reviewer: { kind: "model", selection: { instanceId: codex, model: "partner-model" } },
  reviewTrigger: "always",
  maxFixRounds: 1,
};
const binding = toThreadModelPartnerBinding(preset);
const withDefault = Story.make({
  name: "model-partner",
  settings: { modelPartners: [preset], defaultModelPartnerId: preset.id },
});
const withClaude = {
  providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
} as const;
const reviewedByClaude: ModelPartnerPreset = {
  ...preset,
  reviewer: { kind: "model", selection: { instanceId: claude, model: opusModel } },
};
const refuseTurn = (thread: ReturnType<typeof Thread.ref>, expected: string | RegExp) =>
  Story.projection(thread, ({ turnItems }: OrchestrationV2ThreadProjection) => {
    const error = turnItems.findLast((item) => item.type === "error");
    assert.equal(error?.title, "Model partner unavailable");
    const message = error?.failure?.message ?? "";
    if (typeof expected === "string") assert.equal(message, expected);
    else assert.match(message, expected);
  });
/** A provider as the registry reports it, ready and listing the reviewer's model unless overridden. */
const serverProvider = (overrides: Partial<ServerProvider>): ServerProvider => ({
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: opusModel, name: "Claude Opus 4.6", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});
/**
 * A story whose server reads the reviewer's provider as `reported`, and a ready codex for the
 * lead. Both instances are switched on in settings, as one the registry lists always is.
 */
const registryStory = (name: string, reported: ServerProvider) =>
  Story.make({
    name: `partner-${name}`,
    ...withClaude,
    providerRegistry: [
      {
        ...serverProvider({}),
        instanceId: codex,
        driver: ProviderDriverKind.make("codex"),
        models: [],
      },
      reported,
    ],
  });

describe("Spec: Model partner", () => {
  it.effect.each([
    [claude, "/goal ship it", /<t3_model_partner preset="Lead → Partner">/],
    [claude, "/goal clear", null],
    [codex, "/goal ship it", null],
  ] as const)(
    "routes partner context beside %s command %s",
    ([instanceId, text, goalPromptContext]) => {
      const thread = Thread.ref("goal");
      const modelSelection = {
        instanceId,
        model: instanceId === claude ? opusModel : "codex-model",
      };
      return Story.make({ name: "partner-goal", ...withClaude })(
        Story.when(Thread.create(thread, { modelSelection, modelPartner: binding })),
        Story.when(Thread.send(thread, text)),
        Story.call(Provider.startTurn, { threadId: thread, text, goalPromptContext }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect("binds the default partner to a thread a person starts, and to no other", () => {
    const person = Thread.ref("person");
    const solo = Thread.ref("solo");
    const agent = Thread.ref("agent");
    return withDefault(
      Story.when(
        Thread.create(person),
        Thread.create(solo, { modelPartner: null }),
        Thread.create(agent, { createdBy: "agent" }),
      ),
      Story.shell(person, (shell) => assert.deepEqual(shell.modelPartner, binding)),
      Story.projection(person, ({ thread }) => assert.deepEqual(thread.modelPartner, binding)),
      Story.projection(solo, ({ thread }) => assert.isNull(thread.modelPartner)),
      Story.shell(solo, (shell) => assert.isUndefined(shell.modelPartner)),
      Story.shell(agent, (shell) => assert.isUndefined(shell.modelPartner)),
    );
  });

  it.effect("sets a partner once, and the next turn's prompt carries it", () => {
    const thread = Thread.ref("set");
    return withDefault(
      Story.when(Thread.create(thread, { modelPartner: null })),
      Story.when(Thread.setPartner(thread, binding), Thread.setPartner(thread, binding)),
      Story.shell(thread, (shell) => assert.deepEqual(shell.modelPartner, binding)),
      Story.events(thread, (events) =>
        assert.equal(events.filter((event) => event.type === "thread.partner-updated").length, 1),
      ),
      Story.when(Thread.send(thread, "ship it")),
      Story.turnStarts(thread, /<t3_model_partner preset="Lead → Partner">[\s\S]*ship it$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect(
    "starts a turn for a partner with a policy, naming its caps and who enforces them",
    () => {
      const thread = Thread.ref("policy");
      const guided: ModelPartnerPreset = {
        ...preset,
        id: ModelPartnerPresetId.make("guided"),
        name: "Guided",
        policy: RECOMMENDED_MODEL_PARTNER_POLICY,
      };
      return withDefault(
        Story.when(Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(guided) })),
        Story.when(Thread.send(thread, "ship it")),
        Story.turnStarts(
          thread,
          /<t3_model_partner preset="Guided">\n[\s\S]*- Review: always, fix<=1, reviews<=4, leadFix<=2, stalled<=2\n[\s\S]*3\. Review: fresh delegate_task\(role="review"\) per trigger[\s\S]*Lead takes over small fixes for at most 2 rounds; after 2 stalled rounds on one issue[\s\S]*fix and review caps are server-enforced[\s\S]*ship it$/,
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      );
    },
  );

  it.effect("records on the server when a thread binds a preset, once a minute at most", () => {
    const thread = Thread.ref("touch");
    const again = Thread.ref("touch-again");
    let firstUse: string | undefined;
    return withDefault(
      // The default a new thread inherits is not a choice, so it records nothing.
      Story.when(Thread.create(thread, { modelPartner: null })),
      Story.settings((settings) => assert.isUndefined(settings.modelPartners[0]?.lastUsedAt)),
      Story.when(Thread.setPartner(thread, binding)),
      Story.settings((settings) => {
        assert.isDefined(settings.modelPartners[0]?.lastUsedAt);
        firstUse = settings.modelPartners[0]?.lastUsedAt;
      }),
      Story.when(Thread.create(again, { modelPartner: binding })),
      Story.settings((settings) => assert.equal(settings.modelPartners[0]?.lastUsedAt, firstUse)),
    );
  });

  it.effect("rebinds the partner as a turn starts, and that same turn follows it", () => {
    const thread = Thread.ref("rebind");
    return withDefault(
      Story.when(Thread.create(thread, { modelPartner: null })),
      Story.when(Thread.send(thread, "ship it", { modelPartner: binding })),
      Story.turnStarts(thread, /<t3_model_partner preset="Lead → Partner">[\s\S]*ship it$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
      Story.shell(thread, (shell) => assert.deepEqual(shell.modelPartner, binding)),
      Story.events(thread, (events) =>
        assert.equal(events.filter((event) => event.type === "thread.partner-updated").length, 1),
      ),
    );
  });

  it.effect("refuses a partner on a side chat, whose turns then run without one", () => {
    const parent = Thread.ref("side-parent");
    const side = Thread.ref("side-chat");
    return withDefault(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "base context")),
      Story.turnStarts(parent, /<t3_model_partner[\s\S]*base context$/),
      Story.emit(Provider.assistantMessage(parent, "PARENT_DONE")),
      Story.emit(Provider.turnCompleted(parent)),
      Story.shell(parent, (shell) => assert.deepEqual(shell.modelPartner, binding)),

      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.setPartner(side, binding)),
      Story.rejected("OrchestratorDispatchError", /side chat or a thread an agent drives/),
      Story.shell(side, (shell) => assert.isUndefined(shell.modelPartner)),

      // A send that names a partner still goes out; the side chat stays solo. Its first turn
      // forks the provider thread natively before it starts.
      Story.when(Thread.send(side, "quick question", { modelPartner: binding })),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(side, /^(?![\s\S]*t3_model_partner)[\s\S]*quick question$/),
      Story.emit(Provider.turnCompleted(side)),
      Story.runs(side, ["completed"]),
      Story.shell(side, (shell) => assert.isUndefined(shell.modelPartner)),
      Story.settings((settings) => assert.isUndefined(settings.modelPartners[0]?.lastUsedAt)),
    );
  });

  it.effect("gives a parent's partner to its own turns and never to a delegated child", () => {
    const parent = Thread.ref("parent");
    const child = Thread.ref("child");
    return withDefault(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "delegate a review")),
      Story.turnStarts(parent, /<t3_model_partner[\s\S]*delegate a review$/),

      Story.when(Thread.delegate(parent, "review diff", { as: child })),
      Story.turnStarts(child, /^(?![\s\S]*t3_model_partner)[\s\S]*review diff$/),
      Story.shell(child, (shell) => assert.isUndefined(shell.modelPartner)),

      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /<t3_model_partner[\s\S]*DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect(
    "starts a lead turn with an explicit UNAVAILABLE notice when a partner model's provider is missing",
    () => {
      const thread = Thread.ref("unavailable");
      const gone: ModelPartnerPreset = {
        ...preset,
        id: ModelPartnerPresetId.make("gone"),
        name: "Gone",
        reviewer: {
          kind: "model",
          selection: { instanceId: ProviderInstanceId.make("partner-gone"), model: "m" },
        },
      };
      return Story.make({ name: "model-partner-unavailable" })(
        Story.when(Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(gone) })),
        Story.when(Thread.send(thread, "ship it")),
        Story.turnStarts(
          thread,
          /<t3_model_partner preset="Gone">[\s\S]*- Reviewer: UNAVAILABLE \(provider missing\)[\s\S]*do not delegate or substitute[\s\S]*ship it$/,
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      );
    },
  );

  it.effect(
    "starts a lead turn with an explicit UNAVAILABLE notice when a partner runs on an unchecked remote environment",
    () => {
      const thread = Thread.ref("remote");
      const elsewhere: ModelPartnerPreset = {
        ...preset,
        reviewer: {
          kind: "model",
          selection: { instanceId: codex, model: "partner-model" },
          environmentId: EnvironmentId.make("env-laptop"),
        },
      };
      return Story.make({ name: "partner-remote" })(
        Story.when(Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(elsewhere) })),
        Story.when(Thread.send(thread, "ship it")),
        Story.turnStarts(
          thread,
          /<t3_model_partner preset="Lead → Partner">[\s\S]*- Reviewer: UNAVAILABLE \(environment link unchecked\)[\s\S]*"environmentId":"env-laptop"[\s\S]*ship it$/,
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      );
    },
  );

  it.effect(
    "annotates a partner provider switched off for the project as UNAVAILABLE without blocking lead chat",
    () => {
      const thread = Thread.ref("project-off");
      const projectId = ProjectId.make("project:partner-project-off");
      return Story.make({
        name: "partner-project-off",
        ...withClaude,
        settings: {
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [claude]: { enabled: false } } },
          },
        },
      })(
        Story.when(
          Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(reviewedByClaude) }),
        ),
        Story.when(Thread.send(thread, "ship it")),
        Story.turnStarts(
          thread,
          /<t3_model_partner preset="Lead → Partner">[\s\S]*- Reviewer: UNAVAILABLE \(provider disabled\)[\s\S]*ship it$/,
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      );
    },
  );

  it.effect("runs that same partner where the project leaves its provider on", () => {
    const thread = Thread.ref("project-on");
    return Story.make({ name: "partner-project-on", ...withClaude })(
      Story.when(
        Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(reviewedByClaude) }),
      ),
      Story.when(Thread.send(thread, "ship it")),
      Story.turnStarts(
        thread,
        /<t3_model_partner[\s\S]*- Reviewer: delegate_task\(role="review"[\s\S]*ship it$/,
      ),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  for (const [name, reported, why] of [
    ["failed its last check", { status: "error" }, /UNAVAILABLE \(provider check failed\)/],
    ["lists no models", { models: [] }, /UNAVAILABLE \(model not in catalog\)/],
    [
      "is signed out",
      { auth: { status: "unauthenticated" } },
      /UNAVAILABLE \(provider not ready\)/,
    ],
  ] as const) {
    it.effect(
      `annotates a partner provider that ${name} as UNAVAILABLE without blocking lead`,
      () => {
        const thread = Thread.ref("reported");
        return registryStory(name, serverProvider(reported))(
          Story.when(
            Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(reviewedByClaude) }),
          ),
          Story.when(Thread.send(thread, "ship it")),
          Story.turnStarts(thread, why),
          Story.emit(Provider.turnCompleted(thread)),
          Story.runs(thread, ["completed"]),
        );
      },
    );
  }

  it.effect("runs a partner whose provider the registry reports ready with its model", () => {
    const thread = Thread.ref("reported-ready");
    return registryStory("ready", serverProvider({}))(
      Story.when(
        Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(reviewedByClaude) }),
      ),
      Story.when(Thread.send(thread, "ship it")),
      Story.turnStarts(
        thread,
        /<t3_model_partner[\s\S]*- Reviewer: delegate_task\(role="review"[\s\S]*ship it$/,
      ),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect(
    "allows read-only planner delegation in plan mode when an independent planner is ready",
    () => {
      const thread = Thread.ref("plan-with-planner");
      const plannedByClaude: ModelPartnerPreset = {
        ...preset,
        id: ModelPartnerPresetId.make("planner-team"),
        name: "Opus Planner",
        planner: { kind: "model", selection: { instanceId: claude, model: opusModel } },
        reviewer: null,
      };
      return registryStory("plan-ready", serverProvider({}))(
        Story.when(
          Thread.create(thread, {
            interactionMode: "plan",
            modelPartner: toThreadModelPartnerBinding(plannedByClaude),
          }),
        ),
        Story.when(Thread.send(thread, "design the architecture")),
        Story.turnStarts(
          thread,
          /<t3_model_partner preset="Opus Planner">[\s\S]*Plan mode is active: you may delegate read-only research \(role="research"\) or architecture design \(role="design"\) to Planner; never delegate implementation\.[\s\S]*- Planner: delegate_task\(role="research"\|"design", interactionMode="plan"[\s\S]*design the architecture$/,
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      );
    },
  );

  it.effect("refuses a turn whose partner cannot be described within its prompt budget", () => {
    const thread = Thread.ref("huge");
    const huge: ModelPartnerPreset = {
      ...preset,
      id: ModelPartnerPresetId.make("huge"),
      name: "Huge",
      reviewer: { kind: "model", selection: { instanceId: codex, model: "m".repeat(2_200) } },
    };
    return Story.make({ name: "partner-huge" })(
      Story.when(Thread.create(thread, { modelPartner: toThreadModelPartnerBinding(huge) })),
      Story.when(Thread.send(thread, "ship it")),
      Story.runs(thread, ["failed"]),
      refuseTurn(thread, /names models whose ids are too long to describe in a turn/),
    );
  });
});
