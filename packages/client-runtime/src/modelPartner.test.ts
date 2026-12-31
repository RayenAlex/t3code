import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ModelPartnerAcceptanceSnapshot,
  type ModelPartnerDelegationPurpose,
  type ModelPartnerPreset,
  type ModelPartnerReportUsage,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  ModelPartnerPresetId,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildManualReviewPrompt,
  buildModelPartnerAvailableInstances,
  applyModelPartnerReportSummary,
  buildModelPartnerReport,
  checkModelPartnerAvailability,
  deriveTurnPartnerProgress,
  detectSavablePartnerFromTurn,
  formatModelPartnerCompactLabel,
  formatModelSelectionOptionSummary,
  isModelPartnerAcceptancePassed,
  isModelPartnerOpenBlocker,
  isModelPartnerRedesignRequired,
  isModelPartnerVerdictCalibrated,
  effectiveModelPartnerReviewVerdict,
  modelPartnerFindingCalibrationBadge,
  isUnstartedModelImplement,
  latestUserTurnRunIds,
  matchModelPartnerPreset,
  type ModelPartnerTurnStep,
  type PartnerTurnActivity,
  type PartnerTurnSubagent,
  parsePartnerSlashCommand,
  partnerAcceptanceOfSubagents,
  partnerTurnActivity,
  partnerTurnHasCodeChanges,
  partnerTurnHasPendingBackgroundWork,
  partnerTurnSubagentsOf,
  resolveModelPartnerTargetLabel,
  selectModelPartnerRunningStep,
  sortModelPartnerPresetsByMru,
  toThreadModelPartnerBinding,
} from "./modelPartner.ts";
import { applyOrchestrationV2ProjectionEvent } from "./state/orchestrationV2Projection.ts";
import { toThreadModelPartnerBinding as viaStateModels } from "./state/models.ts";
import { v2Projection, v2ThreadId } from "./state/orchestrationV2TestFixtures.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const lead: ModelPartnerRoleTarget = { kind: "lead" };
const leadSelection = createModelSelection(codex, "gpt-5.4");
const sonnet = createModelSelection(claude, "claude-sonnet-4-6");
const opus = createModelSelection(claude, "claude-opus-4-6");
const model = (selection: ModelSelection): ModelPartnerRoleTarget => ({
  kind: "model",
  selection,
});

const binding = (
  overrides: Partial<ThreadModelPartnerBinding> = {},
): ThreadModelPartnerBinding => ({
  presetId: null,
  name: "Night shift",
  implementer: model(sonnet),
  reviewer: lead,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
  ...overrides,
});

const preset = (id: string, name: string, lastUsedAt?: string): ModelPartnerPreset => ({
  id: ModelPartnerPresetId.make(id),
  name,
  implementer: lead,
  reviewer: null,
  reviewTrigger: "manual",
  maxFixRounds: 0,
  ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
});

const subagent = (
  threadId: string,
  role: string | null,
  status: string,
  modelSelection: ModelSelection | null = null,
  partnerPurpose?: ModelPartnerDelegationPurpose,
) => ({
  threadId: ThreadId.make(threadId),
  role,
  status,
  modelSelection,
  ...(partnerPurpose === undefined ? {} : { partnerPurpose }),
});

const stepStates = (progress: {
  readonly steps: ReadonlyArray<{ readonly id: string; readonly status: string }>;
}) => progress.steps.map(({ id, status }) => [id, status]);

describe("checkModelPartnerAvailability", () => {
  const instance = (enabled: boolean, models?: ReadonlyArray<string>) => ({ enabled, models });
  const instances = new Map<ProviderInstanceId, ReturnType<typeof instance>>([
    [claude, instance(true, ["claude-opus-4-6"])],
    [codex, instance(true)],
  ]);
  const gone = createModelSelection(ProviderInstanceId.make("gone"), "some-model");
  const check = (
    partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer">,
    availableInstances: ReadonlyMap<ProviderInstanceId, ReturnType<typeof instance>> = instances,
  ) => checkModelPartnerAvailability({ partner, availableInstances, leadSelection });

  it("passes a role whose instance is on and lists its model", () => {
    expect(check({ implementer: model(opus), reviewer: lead })).toEqual({
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    // Without a model list only the instance's switch can be checked.
    expect(check({ implementer: model(leadSelection), reviewer: null })).toMatchObject({
      status: "ready",
    });
  });

  it("fails closed on an unknown or switched-off instance, or a model the instance no longer lists", () => {
    expect(check({ implementer: model(sonnet), reviewer: null })).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "implementer", selection: sonnet, reason: "model" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
    expect(check({ implementer: model(gone), reviewer: null }).missingRoles).toEqual([
      { role: "implementer", selection: gone, reason: "instance" },
    ]);
    const off = new Map(instances);
    off.set(codex, instance(false));
    expect(check({ implementer: model(opus), reviewer: model(leadSelection) }, off)).toMatchObject({
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: leadSelection, reason: "disabled" }],
    });
  });

  it("keeps a remote role unchecked without link state, and warns when two roles share a model", () => {
    const remote = {
      kind: "model",
      selection: gone,
      environmentId: EnvironmentId.make("remote"),
    } as const;
    expect(check({ implementer: remote, reviewer: null }).status).toBe("ready");
    expect(check({ implementer: lead, reviewer: model(leadSelection) }).sameModelWarning).toBe(
      true,
    );
    expect(check({ implementer: model(opus), reviewer: model(opus) }).sameModelWarning).toBe(true);
    expect(check({ implementer: model(opus), reviewer: lead }).sameModelWarning).toBe(false);
  });
});

describe("sortModelPartnerPresetsByMru", () => {
  const presets = [
    preset("stale", "Stale", "2026-01-01T00:00:00.000Z"),
    preset("fresh", "Fresh", "2026-12-01T00:00:00.000Z"),
    preset("never-b", "B never"),
    preset("never-a", "A never"),
    preset("chosen", "Chosen", "2026-06-01T00:00:00.000Z"),
  ];
  const ids = (sorted: ReadonlyArray<ModelPartnerPreset>) => sorted.map(({ id }) => id);

  it("puts the default first, then the rest by last use and finally by name, without reordering the input", () => {
    expect(ids(sortModelPartnerPresetsByMru(presets, ModelPartnerPresetId.make("chosen")))).toEqual(
      ["chosen", "fresh", "stale", "never-a", "never-b"],
    );
    expect(ids(sortModelPartnerPresetsByMru(presets, null))).toEqual([
      "fresh",
      "chosen",
      "stale",
      "never-a",
      "never-b",
    ]);
    expect(ids(presets)).toEqual(["stale", "fresh", "never-b", "never-a", "chosen"]);
  });
});

describe("deriveTurnPartnerProgress", () => {
  const ended = {
    hasCodeChanges: true,
    isTurnRunning: false,
  };

  it("returns no steps for a thread without a partner", () => {
    expect(deriveTurnPartnerProgress({ activePartner: null, subagents: [], ...ended })).toEqual({
      steps: [],
      needsManualReviewFallback: false,
      canRequestManualReview: false,
    });
  });

  it("reads implement, review, and fix rounds from the subagents in the order they ran", () => {
    const progress = deriveTurnPartnerProgress({
      activePartner: binding({ implementer: lead, reviewer: model(opus) }),
      subagents: [
        subagent("review-1", "review", "completed", opus),
        subagent("fix-1", "implementation", "completed", opus),
        subagent("review-2", "review", "completed", opus),
      ],
      ...ended,
    });
    expect(stepStates(progress)).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["fix", "done"],
    ]);
    expect(progress.steps[2]?.subagentThreadId).toBe(ThreadId.make("fix-1"));
    expect(progress.steps[2]?.roleTarget).toEqual(lead);
    expect(progress.needsManualReviewFallback).toBe(false);
  });

  it("shows a delegated implementer as running while its subagent works and the review as not started", () => {
    const progress = deriveTurnPartnerProgress({
      activePartner: binding(),
      subagents: [subagent("impl-1", "implementation", "running", sonnet)],
      hasCodeChanges: false,
      isTurnRunning: true,
    });
    expect(stepStates(progress)).toEqual([
      ["implement", "running"],
      ["review", "idle"],
      ["fix", "idle"],
    ]);
    expect(progress.steps[0]?.subagentThreadId).toBe(ThreadId.make("impl-1"));
    expect(progress.needsManualReviewFallback).toBe(false);
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ maxFixRounds: 0 }),
          subagents: [],
          hasCodeChanges: false,
          isTurnRunning: true,
        }),
      ),
    ).toEqual([
      ["implement", "running"],
      ["review", "idle"],
    ]);
  });

  it("offers a manual review when a code-changing turn ended without one", () => {
    const skipped = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus) }),
      subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
      ...ended,
    });
    expect(skipped.needsManualReviewFallback).toBe(true);
    expect(skipped.canRequestManualReview).toBe(true);
    expect(stepStates(skipped)).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);
    // A review the user asked for is not a missed one, and neither is a turn still running.
    const manual = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus), reviewTrigger: "manual" }),
      subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
      ...ended,
    });
    expect(manual.needsManualReviewFallback).toBe(true);
    expect(manual.canRequestManualReview).toBe(true);
    expect(stepStates(manual)[1]).toEqual(["review", "idle"]);
    // A lead self-review does not delegate a review subagent, so it stays neutral without warning.
    const leadSelfReview = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: lead }),
      subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
      ...ended,
    });
    expect(leadSelfReview.needsManualReviewFallback).toBe(false);
    expect(leadSelfReview.canRequestManualReview).toBe(true);
    expect(stepStates(leadSelfReview)).toEqual([
      ["implement", "done"],
      ["review", "idle"],
      ["fix", "idle"],
    ]);
    expect(
      deriveTurnPartnerProgress({
        activePartner: binding({ reviewer: model(opus), reviewTrigger: "always" }),
        subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
        hasCodeChanges: false,
        isTurnRunning: false,
      }),
    ).toMatchObject({ needsManualReviewFallback: false, canRequestManualReview: false });
    expect(
      deriveTurnPartnerProgress({
        activePartner: binding({ reviewer: model(opus) }),
        subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
        hasCodeChanges: true,
        isTurnRunning: true,
      }),
    ).toMatchObject({ needsManualReviewFallback: false, canRequestManualReview: false });
    // A subagent that ended any other way ended the turn too, so the review it skipped is owed.
    for (const status of ["failed", "cancelled", "interrupted"]) {
      expect(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: [subagent("impl-1", "implementation", status, sonnet, "implement")],
          ...ended,
        }),
      ).toMatchObject({ needsManualReviewFallback: true, canRequestManualReview: true });
    }
  });

  it("keeps the turn open while a subagent it delegated or work it left behind is still at work", () => {
    const owed = binding({ reviewer: model(opus) });
    const leadImplementing = binding({ implementer: lead, reviewer: model(opus) });
    type Waiting = {
      readonly activePartner: ThreadModelPartnerBinding;
      readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
      readonly steps: string;
      readonly turnActivity?: ReadonlyArray<PartnerTurnActivity> | undefined;
      /** The work at work is a task the turn left behind, not a subagent of the list. */
      readonly hasPendingBackgroundWork?: boolean | undefined;
    };
    const atWork = ({
      activePartner,
      subagents,
      turnActivity,
      hasPendingBackgroundWork,
    }: Waiting) =>
      deriveTurnPartnerProgress({
        activePartner,
        subagents,
        hasCodeChanges: true,
        isTurnRunning: false,
        ...(turnActivity === undefined ? {} : { turnActivity }),
        ...(hasPendingBackgroundWork === undefined ? {} : { hasPendingBackgroundWork }),
      });
    const implemented = subagent("impl-1", "implementation", "completed", sonnet, "implement");
    const reviewed = subagent("review-1", "review", "completed", opus, "review");
    const waitingReview = subagent("review-1", "review", "waiting", opus, "review");
    const stepLine = (progress: Parameters<typeof stepStates>[0]) =>
      stepStates(progress)
        .map(([id, status]) => `${id}:${status}`)
        .join(" ");
    // The lead's run ended to wait on each of these, so the turn is not over until they are and no
    // review is owed yet. A step still shows its own work: one that finished does not run again.
    const waiting: ReadonlyArray<Waiting> = [
      {
        activePartner: owed,
        subagents: [subagent("impl-1", "implementation", "running", sonnet, "implement")],
        steps: "implement:running review:idle fix:idle",
      },
      // A parked task waits for a child of its own, so it is at work too.
      {
        activePartner: owed,
        subagents: [implemented, waitingReview],
        steps: "implement:done review:running fix:idle",
      },
      {
        activePartner: owed,
        subagents: [
          implemented,
          reviewed,
          subagent("fix-1", "implementation", "running", sonnet, "implementer_fix"),
        ],
        steps: "implement:done review:done fix:running",
      },
      {
        activePartner: binding({
          planner: model(opus),
          implementer: model(sonnet),
          reviewer: model(opus),
        }),
        subagents: [subagent("plan-1", "research", "waiting", opus, "plan")],
        steps: "plan:running implement:idle review:idle fix:idle",
      },
      // Only the lead's own edit changed code, so no implementer subagent ever ran.
      {
        activePartner: owed,
        subagents: [waitingReview],
        steps: "implement:idle review:running fix:idle",
      },
      // The lead implemented itself and delegated the review; its own step stays done.
      {
        activePartner: leadImplementing,
        subagents: [waitingReview],
        steps: "implement:done review:running fix:idle",
      },
      // The lead fixed the findings and asked for another review; the fix it made is finished.
      {
        activePartner: leadImplementing,
        subagents: [reviewed, subagent("review-2", "review", "waiting", opus, "review")],
        turnActivity: [{ threadId: ThreadId.make("review-1") }, { fileChange: true }],
        steps: "implement:done review:running lead_fix:done",
      },
      // A lead that implements itself and left research running: its own work is done, the turn is not.
      {
        activePartner: leadImplementing,
        subagents: [subagent("research-1", "research", "running", leadSelection)],
        steps: "implement:done review:idle fix:idle",
      },
      // A subagent the provider runs itself is not in the list; what the turn left behind still holds it.
      {
        activePartner: owed,
        subagents: [],
        hasPendingBackgroundWork: true,
        steps: "implement:idle review:idle fix:idle",
      },
      {
        activePartner: owed,
        subagents: [implemented],
        hasPendingBackgroundWork: true,
        steps: "implement:done review:idle fix:idle",
      },
    ];
    for (const row of waiting) {
      const progress = atWork(row);
      expect(stepLine(progress)).toBe(row.steps);
      expect(progress).toMatchObject({
        needsManualReviewFallback: false,
        canRequestManualReview: false,
      });
    }
  });

  it("marks a review that failed instead of completing", () => {
    const progress = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus) }),
      subagents: [
        subagent("impl-1", "implementation", "completed", sonnet),
        subagent("review-1", "review", "failed", opus),
      ],
      ...ended,
    });
    expect(stepStates(progress)).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);
    expect(progress.needsManualReviewFallback).toBe(true);
  });

  it("counts only a review by the partner's own reviewer, in this environment or the named one", () => {
    const remote = EnvironmentId.make("env-laptop");
    const reviewed = (modelSelection: ModelSelection | null) =>
      subagent("review-1", "review", "completed", modelSelection);
    const elsewhere = (
      modelSelection: ModelSelection,
      environmentId: EnvironmentId,
    ): ModelPartnerRoleTarget => ({ kind: "model", selection: modelSelection, environmentId });
    const progress = (reviewer: ModelPartnerRoleTarget, review: PartnerTurnSubagent) =>
      deriveTurnPartnerProgress({
        activePartner: binding({ implementer: lead, reviewer }),
        subagents: [review],
        leadSelection,
        ...ended,
      });
    // Another model's review does not stand in for the reviewer the partner asks for.
    const foreign = progress(model(opus), reviewed(sonnet));
    expect(foreign.needsManualReviewFallback).toBe(true);
    expect(stepStates(foreign)[1]).toEqual(["review", "warn"]);
    expect(progress(model(opus), reviewed(opus)).steps[1]).toEqual({
      id: "review",
      status: "done",
      roleTarget: model(opus),
      subagentThreadId: ThreadId.make("review-1"),
    });
    // A task kept before its model cannot be told apart when it ran in the expected environment,
    // but an environment mismatch still rules it out.
    expect(progress(model(opus), reviewed(null)).steps[1]?.status).toBe("done");
    const otherRemote = EnvironmentId.make("env-desktop");
    expect(
      progress(elsewhere(opus, remote), { ...reviewed(null), environmentId: otherRemote })
        .needsManualReviewFallback,
    ).toBe(true);
    expect(
      progress(model(opus), { ...reviewed(null), environmentId: remote }).needsManualReviewFallback,
    ).toBe(true);
    // The same model on another environment is another target, whichever side the reviewer names.
    const there = { ...reviewed(opus), environmentId: remote };
    expect(progress(model(opus), there).needsManualReviewFallback).toBe(true);
    const remoteReviewer = progress(elsewhere(opus, remote), there);
    expect(remoteReviewer.needsManualReviewFallback).toBe(false);
    expect(remoteReviewer.steps[1]).toEqual({
      id: "review",
      status: "done",
      roleTarget: elsewhere(opus, remote),
      subagentThreadId: ThreadId.make("review-1"),
      subagentEnvironmentId: remote,
    });
    expect(progress(elsewhere(opus, remote), reviewed(opus)).needsManualReviewFallback).toBe(true);
    // A lead reviewer self-reviews without triggering the missing-review warning fallback.
    expect(progress(lead, reviewed(sonnet)).needsManualReviewFallback).toBe(false);
    expect(progress(lead, reviewed(sonnet)).canRequestManualReview).toBe(true);
    expect(progress(lead, reviewed(leadSelection)).needsManualReviewFallback).toBe(false);
    expect(progress(lead, reviewed(leadSelection)).canRequestManualReview).toBe(false);
  });

  it("prepends a plan step only when a separate planner is configured and a matching research or design subagent ran", () => {
    const remote = EnvironmentId.make("env-laptop");
    const withPlanner = binding({
      planner: model(opus),
      implementer: model(sonnet),
      reviewer: model(opus),
    });
    const withRemotePlanner = binding({
      planner: { kind: "model", selection: opus, environmentId: remote },
      implementer: model(sonnet),
      reviewer: model(opus),
    });

    // Without research/design subagents, steps match v1.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: withPlanner,
          subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
          ...ended,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);

    // Unrelated research on another model, another environment, or missing model identity must not bind to plan.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: withPlanner,
          subagents: [
            subagent("wrong-model", "research", "completed", sonnet),
            { ...subagent("wrong-env", "research", "completed", opus), environmentId: remote },
            subagent("missing-model", "research", "completed", null),
            subagent("impl-1", "implementation", "completed", sonnet),
          ],
          ...ended,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);

    // While a matching remote research subagent runs, plan is running and implement stays idle until started.
    const planning = deriveTurnPartnerProgress({
      activePartner: withRemotePlanner,
      subagents: [{ ...subagent("plan-1", "research", "running", opus), environmentId: remote }],
      hasCodeChanges: false,
      isTurnRunning: true,
    });
    expect(stepStates(planning)).toEqual([
      ["plan", "running"],
      ["implement", "idle"],
      ["review", "idle"],
      ["fix", "idle"],
    ]);
    expect(planning.steps[0]).toEqual({
      id: "plan",
      status: "running",
      roleTarget: { kind: "model", selection: opus, environmentId: remote },
      subagentThreadId: ThreadId.make("plan-1"),
      subagentEnvironmentId: remote,
    });

    // Completed design + implementation + review yields all four steps.
    const full = deriveTurnPartnerProgress({
      activePartner: withPlanner,
      subagents: [
        subagent("design-1", "design", "completed", opus),
        subagent("impl-1", "implementation", "completed", sonnet),
        subagent("review-1", "review", "completed", opus),
      ],
      ...ended,
    });
    expect(stepStates(full)).toEqual([
      ["plan", "done"],
      ["implement", "done"],
      ["review", "done"],
      ["fix", "idle"],
    ]);

    // When planner is lead, research subagents do not add a separate plan step.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ planner: lead, reviewer: model(opus) }),
          subagents: [
            subagent("plan-1", "research", "completed", opus),
            subagent("impl-1", "implementation", "completed", sonnet),
          ],
          ...ended,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);
  });

  it("reads the purpose the server gave each task, so a later implementation is not a fix round", () => {
    const progress = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus) }),
      subagents: [
        subagent("impl-1", "implementation", "completed", sonnet, "implement"),
        subagent("review-1", "review", "completed", opus, "review"),
        subagent("fix-1", "implementation", "completed", sonnet, "implementer_fix"),
        subagent("impl-2", "implementation", "running", sonnet, "implement"),
      ],
      hasCodeChanges: true,
      isTurnRunning: true,
    });
    expect(stepStates(progress)).toEqual([
      ["implement", "running"],
      ["review", "done"],
      ["fix", "done"],
    ]);
    // The fix round is the task the server sent back; the implement step follows the latest implementation.
    expect(progress.steps[0]?.subagentThreadId).toBe(ThreadId.make("impl-2"));
    expect(progress.steps[2]?.subagentThreadId).toBe(ThreadId.make("fix-1"));
    expect(progress.fixCount).toBe(1);
    expect(progress.reviewCount).toBe(1);
    // A review the server stamped is the partner's own, whatever model it ran on.
    expect(
      deriveTurnPartnerProgress({
        activePartner: binding({ reviewer: model(opus) }),
        subagents: [
          subagent("impl-1", "implementation", "completed", sonnet, "implement"),
          subagent("review-1", "review", "completed", sonnet, "review"),
        ],
        ...ended,
      }),
    ).toMatchObject({ needsManualReviewFallback: false, reviewCount: 1, fixCount: 0 });
  });

  it("keeps an implementation another model ran off the implementer's steps", () => {
    const progress = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus) }),
      subagents: [
        subagent("impl-1", "implementation", "completed", sonnet),
        subagent("review-1", "review", "completed", opus),
        subagent("extra-1", "implementation", "running", leadSelection),
      ],
      ...ended,
    });
    expect(stepStates(progress)).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["fix", "idle"],
    ]);
    expect(progress.steps[0]?.subagentThreadId).toBe(ThreadId.make("impl-1"));
    expect(progress.steps[2]?.subagentThreadId).toBeUndefined();
    expect(progress.fixCount).toBe(0);
    // A task recorded without its model is still read the way it was before.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: [
            subagent("impl-1", "implementation", "completed", sonnet),
            subagent("review-1", "review", "completed", opus),
            subagent("old-1", "implementation", "completed", null),
          ],
          ...ended,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["fix", "done"],
    ]);
  });

  it("shows a plan step only where the planner is not the lead planning in its own turn", () => {
    const highEffort = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const progress = (
      planner: ModelPartnerRoleTarget,
      plan: PartnerTurnSubagent,
      lead: ModelSelection | null = leadSelection,
    ) =>
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ planner, reviewer: model(opus) }),
          subagents: [plan, subagent("impl-1", "implementation", "completed", sonnet)],
          ...(lead === null ? {} : { leadSelection: lead }),
          ...ended,
        }),
      );
    const withoutPlan = [
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ];
    // The planner is the lead's own model, so research on it is the lead's own and gets no step.
    expect(
      progress(model(leadSelection), subagent("plan-1", "research", "completed", leadSelection)),
    ).toEqual(withoutPlan);
    // Another effort makes it another planner.
    expect(
      progress(model(highEffort), subagent("plan-1", "research", "completed", highEffort)),
    ).toEqual([["plan", "done"], ...withoutPlan]);
    // A plan the server started for the partner still shows, unless it ran as the lead's own model.
    expect(
      progress(model(leadSelection), subagent("plan-1", "design", "completed", opus, "plan")),
    ).toEqual([["plan", "done"], ...withoutPlan]);
    expect(
      progress(
        model(leadSelection),
        subagent("plan-1", "design", "completed", leadSelection, "plan"),
      ),
    ).toEqual(withoutPlan);
    // Without the lead's model nothing sets the planner apart.
    expect(
      progress(
        model(leadSelection),
        subagent("plan-1", "research", "completed", leadSelection),
        null,
      ),
    ).toEqual([["plan", "done"], ...withoutPlan]);
  });

  it("shows the lead's own fix in place of the implementer's once it changed code after the review", () => {
    const implemented = subagent("impl-1", "implementation", "completed", sonnet);
    const reviewed = [implemented, subagent("review-1", "review", "completed", opus)];
    const afterLeadEdit = {
      hasCodeChanges: true,
      turnActivity: [
        { threadId: ThreadId.make("review-1") },
        { fileChange: true },
      ] satisfies Array<PartnerTurnActivity>,
    };
    const taken = deriveTurnPartnerProgress({
      activePartner: binding({ reviewer: model(opus), maxFixRounds: 0 }),
      subagents: reviewed,
      ...afterLeadEdit,
      isTurnRunning: false,
    });
    expect(stepStates(taken)).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["lead_fix", "done"],
    ]);
    expect(taken.steps[2]).toEqual({ id: "lead_fix", status: "done", roleTarget: lead });
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: reviewed,
          ...afterLeadEdit,
          isTurnRunning: true,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["lead_fix", "running"],
    ]);
    // Without the lead's edit the fix step shows as before.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: reviewed,
          hasCodeChanges: true,
          isTurnRunning: false,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["fix", "idle"],
    ]);
    // An implementer sent back keeps its own step.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: [
            ...reviewed,
            subagent("fix-1", "implementation", "running", sonnet, "implementer_fix"),
          ],
          ...afterLeadEdit,
          isTurnRunning: true,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "done"],
      ["fix", "running"],
    ]);
    // Until a review has run, the lead's edit is nothing the review asked for.
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: binding({ reviewer: model(opus) }),
          subagents: [implemented],
          ...afterLeadEdit,
          isTurnRunning: false,
        }),
      ),
    ).toEqual([
      ["implement", "done"],
      ["review", "warn"],
      ["fix", "idle"],
    ]);
  });
});

describe("selectModelPartnerRunningStep", () => {
  const modelTarget: ModelPartnerRoleTarget = { kind: "model", selection: sonnet };
  const step = (
    id: "plan" | "implement" | "review" | "fix" | "lead_fix",
    status: "running" | "done" | "idle" | "warn",
    extra: { roleTarget?: ModelPartnerRoleTarget | null; subagentThreadId?: ThreadId } = {},
  ): ModelPartnerTurnStep => ({
    id,
    status,
    roleTarget: extra.roleTarget === undefined ? { kind: "lead" } : extra.roleTarget,
    ...(extra.subagentThreadId === undefined ? {} : { subagentThreadId: extra.subagentThreadId }),
  });

  it("reads an implement step opened for a model whose subagent has not started as the lead's own work", () => {
    expect(
      isUnstartedModelImplement(step("implement", "running", { roleTarget: modelTarget })),
    ).toBe(true);
    expect(
      isUnstartedModelImplement(
        step("implement", "running", {
          roleTarget: modelTarget,
          subagentThreadId: ThreadId.make("thread:impl-1"),
        }),
      ),
    ).toBe(false);
    expect(isUnstartedModelImplement(step("implement", "running"))).toBe(false);
    expect(isUnstartedModelImplement(step("review", "running", { roleTarget: modelTarget }))).toBe(
      false,
    );
    expect(isUnstartedModelImplement(step("implement", "done", { roleTarget: modelTarget }))).toBe(
      false,
    );
  });

  it("names the lead's work over a model that has not taken its step, even beside a later step at work", () => {
    const unstarted = step("implement", "running", { roleTarget: modelTarget });
    expect(selectModelPartnerRunningStep([unstarted])).toBe(unstarted);
    const review = step("review", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:review-1"),
    });
    expect(selectModelPartnerRunningStep([unstarted, review])).toBe(review);
  });

  it("reads a review or a fix at work over the lead's own implement step, which runs the whole turn", () => {
    const leadImplement = step("implement", "running");
    const review = step("review", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:review-1"),
    });
    expect(selectModelPartnerRunningStep([leadImplement, review])).toBe(review);
    expect(selectModelPartnerRunningStep([leadImplement, step("review", "done")])).toBe(
      leadImplement,
    );

    const leadFix = step("lead_fix", "running");
    expect(selectModelPartnerRunningStep([leadImplement, step("review", "done"), leadFix])).toBe(
      leadFix,
    );

    const delegated = step("implement", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:impl-1"),
    });
    const fix = step("fix", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:fix-1"),
    });
    expect(selectModelPartnerRunningStep([delegated, step("review", "warn"), fix])).toBe(fix);
    expect(selectModelPartnerRunningStep([delegated, step("review", "warn")])).toBe(delegated);
  });

  it("reads the first step a model has truly taken, in the order the turn runs them", () => {
    const plan = step("plan", "running", { roleTarget: modelTarget });
    const implement = step("implement", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:impl-1"),
    });
    const review = step("review", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:review-1"),
    });
    const fix = step("fix", "running", {
      roleTarget: modelTarget,
      subagentThreadId: ThreadId.make("thread:fix-1"),
    });
    expect(selectModelPartnerRunningStep([plan, implement, review, fix])).toBe(plan);
    expect(selectModelPartnerRunningStep([step("plan", "done"), implement, review])).toBe(review);
    expect(selectModelPartnerRunningStep([step("plan", "done"), implement])).toBe(implement);
    expect(
      selectModelPartnerRunningStep([step("plan", "done"), step("implement", "done"), review, fix]),
    ).toBe(review);
    expect(
      selectModelPartnerRunningStep([
        step("plan", "done"),
        step("implement", "done"),
        step("review", "warn"),
        fix,
      ]),
    ).toBe(fix);
  });

  it("reads nothing at work from a turn with no running step", () => {
    expect(selectModelPartnerRunningStep([])).toBeNull();
    expect(
      selectModelPartnerRunningStep([step("plan", "done"), step("implement", "idle")]),
    ).toBeNull();
  });
});

describe("partnerTurnHasPendingBackgroundWork", () => {
  const turnRun = RunId.make("run:turn");
  const turn = new Set([turnRun]);
  const otherTurnRun = RunId.make("run:old");
  type Task = Parameters<typeof partnerTurnHasPendingBackgroundWork>[0][number];
  const task = (
    taskId: string,
    kind: Task["kind"],
    fields: { readonly awaited?: true; readonly runId?: RunId } = {},
  ): Task => ({ taskId, kind, ...fields });
  const holds = (tasks: ReadonlyArray<Task>) => partnerTurnHasPendingBackgroundWork(tasks, turn);

  it("reads the work of this turn the agent resumes on, and nothing else", () => {
    // Without a `runId` a task cannot be tied to another turn, so it is read as this turn's.
    expect(holds([task("task:native-subagent", "subagent")])).toBe(true);
    expect(holds([task("task:watch", "background_task", { runId: turnRun })])).toBe(true);
    expect(holds([task("task:wait", "command", { awaited: true, runId: turnRun })])).toBe(true);
    // A dev server left running, a pull request watch, and another turn's task hold nothing.
    expect(holds([task("task:server", "command", { runId: turnRun })])).toBe(false);
    expect(holds([task("task:watch", "monitor", { runId: turnRun })])).toBe(false);
    expect(
      holds([task("pull-request-watch:github.com/a/b#12", "monitor", { awaited: true })]),
    ).toBe(false);
    expect(holds([task("task:old-subagent", "subagent", { runId: otherTurnRun })])).toBe(false);
  });
});

describe("detectSavablePartnerFromTurn", () => {
  const solo = { activePartner: null, leadSelection };

  it("stays silent once the thread has a partner, or when every role ran on the lead's model", () => {
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        activePartner: binding(),
        subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
      }),
    ).toBeNull();
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          subagent("impl-1", "implementation", "completed", leadSelection),
          subagent("review-1", "review", "running", leadSelection),
        ],
      }),
    ).toBeNull();
    // A role counts once it completed, not while it still runs.
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [subagent("impl-1", "implementation", "running", sonnet)],
      }),
    ).toBeNull();
  });

  it("drafts the partner a finished turn ran by hand", () => {
    const draft = detectSavablePartnerFromTurn({
      ...solo,
      subagents: [
        subagent("impl-1", "implementation", "completed", sonnet),
        subagent("review-1", "review", "completed", opus),
      ],
    });
    expect(draft).toEqual({
      name: "Claude Sonnet 4.6 → Claude Opus 4.6",
      implementer: model(sonnet),
      reviewer: model(opus),
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          subagent("impl-1", "implementation", "completed", sonnet),
          subagent("review-1", "review", "completed", leadSelection),
        ],
      }),
    ).toEqual({
      name: "Claude Sonnet 4.6 → Lead",
      implementer: model(sonnet),
      reviewer: lead,
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [subagent("impl-1", "implementation", "completed", sonnet)],
      }),
    ).toEqual({
      name: "Claude Sonnet 4.6",
      implementer: model(sonnet),
      reviewer: null,
      reviewTrigger: "on-code-change",
      maxFixRounds: 0,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });
    // A role that ran in a linked environment keeps that environment, even on the lead's own model.
    const remote = EnvironmentId.make("env-laptop");
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          {
            ...subagent("impl-1", "implementation", "completed", leadSelection),
            environmentId: remote,
          },
        ],
      }),
    ).toEqual({
      name: "GPT-5.4",
      implementer: { kind: "model", selection: leadSelection, environmentId: remote },
      reviewer: null,
      reviewTrigger: "on-code-change",
      maxFixRounds: 0,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });

    // A completed research/design subagent with a distinct model populates planner alongside implementation/review.
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          subagent("design-1", "design", "completed", opus),
          subagent("impl-1", "implementation", "completed", sonnet),
          subagent("review-1", "review", "completed", opus),
        ],
      }),
    ).toEqual({
      name: "Claude Opus 4.6 · Claude Sonnet 4.6 → Claude Opus 4.6",
      planner: model(opus),
      implementer: model(sonnet),
      reviewer: model(opus),
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });

    // Research/design alone without implementation or review does not prompt to save a partner.
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [subagent("plan-1", "research", "completed", opus)],
      }),
    ).toBeNull();

    // Research that ran after implementation/review is not misattributed as the preset's planner.
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          subagent("impl-1", "implementation", "completed", sonnet),
          subagent("review-1", "review", "completed", opus),
          subagent("late-research", "research", "completed", opus),
        ],
      }),
    ).toEqual({
      name: "Claude Sonnet 4.6 → Claude Opus 4.6",
      implementer: model(sonnet),
      reviewer: model(opus),
      reviewTrigger: "on-code-change",
      maxFixRounds: 1,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });

    // Pre-execution research is kept even if a later research or design subagent ran after implementation.
    expect(
      detectSavablePartnerFromTurn({
        ...solo,
        subagents: [
          subagent("early-research", "research", "completed", opus),
          subagent("impl-1", "implementation", "completed", sonnet),
          subagent("late-research", "research", "completed", sonnet),
          subagent("late-design", "design", "completed", {
            ...opus,
            model: "claude-haiku-4-5",
          }),
        ],
      }),
    ).toEqual({
      name: "Claude Opus 4.6 · Claude Sonnet 4.6",
      planner: model(opus),
      implementer: model(sonnet),
      reviewer: null,
      reviewTrigger: "on-code-change",
      maxFixRounds: 0,
      policy: RECOMMENDED_MODEL_PARTNER_POLICY,
    });
  });
});

describe("model partner labels and prompt", () => {
  const modelLabel = (selection: ModelSelection) => selection.model;

  it("names a role by its model, or by the lead label", () => {
    expect(resolveModelPartnerTargetLabel(lead, modelLabel, "Me")).toBe("Me");
    expect(resolveModelPartnerTargetLabel(model(opus), modelLabel, "Me")).toBe("claude-opus-4-6");
    expect(formatModelPartnerCompactLabel(binding(), modelLabel)).toBe("claude-sonnet-4-6 → Lead");
    expect(formatModelPartnerCompactLabel(binding({ planner: lead }), modelLabel)).toBe(
      "claude-sonnet-4-6 → Lead",
    );
    expect(
      formatModelPartnerCompactLabel(
        binding({ planner: model(opus), implementer: model(sonnet), reviewer: model(opus) }),
        modelLabel,
      ),
    ).toBe("claude-opus-4-6 · claude-sonnet-4-6 → claude-opus-4-6");
    expect(
      formatModelPartnerCompactLabel(
        binding({ planner: model(opus), implementer: model(sonnet), reviewer: null }),
        modelLabel,
      ),
    ).toBe("claude-opus-4-6 · claude-sonnet-4-6");
    expect(
      formatModelPartnerCompactLabel(
        binding({ implementer: model(opus), reviewer: null }),
        modelLabel,
      ),
    ).toBe("claude-opus-4-6");
    expect(
      formatModelPartnerCompactLabel(
        binding({ implementer: lead, reviewer: model(opus) }),
        modelLabel,
        "Me",
      ),
    ).toBe("Me → claude-opus-4-6");
    expect(
      formatModelPartnerCompactLabel(
        binding({ implementer: model(opus), reviewer: model(opus) }),
        modelLabel,
      ),
    ).toBe("claude-opus-4-6");
  });

  it("formats explicit model selection options cleanly", () => {
    expect(formatModelSelectionOptionSummary(opus)).toBeNull();
    expect(
      formatModelSelectionOptionSummary(
        createModelSelection(claude, "claude-opus-4-6", [{ id: "effort", value: "high" }]),
      ),
    ).toBe("High");
    expect(
      formatModelSelectionOptionSummary(
        createModelSelection(codex, "gpt-5.4", [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "fastMode", value: true },
        ]),
      ),
    ).toBe("Extra High · Fast");
    expect(
      formatModelSelectionOptionSummary(
        createModelSelection(codex, "gpt-5.4", [{ id: "fastMode", value: false }]),
      ),
    ).toBeNull();
  });

  it("builds a manual review prompt that names the partner and the reviewer's exact target", () => {
    const prompt = buildManualReviewPrompt(
      binding({ reviewer: model(opus), focusNote: "Keep the public API stable" }),
    );
    expect(prompt).toContain("Partner: Night shift.");
    expect(prompt).toContain(
      'Review with delegate_task(role="review", target={"providerInstanceId":"claudeAgent","model":"claude-opus-4-6"}) when it is available.',
    );
    expect(prompt).toContain("Focus: Keep the public API stable");
    expect(prompt).toContain("Do not edit files.");
    expect(prompt).toContain(
      "Rank findings by impact with file and line references. Reproduce architecture, data-integrity and security failures. Treat style and speculative edges as advice. Do not edit files.",
    );
    expect(prompt).not.toContain("Report findings by severity");
    expect(prompt).toContain("Read the diff before the code.");
    expect(prompt).toContain('End with a verdict: "approve", or the changes needed to approve.');
    const configured = buildManualReviewPrompt(
      binding({
        reviewer: {
          kind: "model",
          selection: {
            ...opus,
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          environmentId: EnvironmentId.make("env-laptop"),
        },
      }),
    );
    expect(configured).toContain(
      '"options":{"reasoningEffort":"high"},"environmentId":"env-laptop"',
    );
    expect(configured).not.toContain('"options":[');
    const leadReview = buildManualReviewPrompt(binding());
    expect(leadReview).not.toContain("Review with");
    expect(leadReview).not.toContain("Focus:");
  });
});

describe("parsePartnerSlashCommand", () => {
  it.each([
    ["/partner", { kind: "open" }],
    ["  /PARTNER  ", { kind: "open" }],
    ["/partner\nfix the bug", { kind: "open" }],
    ["/partner off", { kind: "off" }],
    ["/partner OFF", { kind: "off" }],
    ["/partner sonnet", { kind: "select", query: "sonnet" }],
    ["/partner  opus review  \n\nand then summarize", { kind: "select", query: "opus review" }],
  ])("reads %j as %j", (text, expected) => {
    expect(parsePartnerSlashCommand(text)).toEqual(expected);
  });

  it.each(["/partners", "/partner-off", "please /partner sonnet", "partner", ""])(
    "leaves %j alone",
    (text) => {
      expect(parsePartnerSlashCommand(text)).toBeNull();
    },
  );
});

describe("thread partner on the client projection", () => {
  it("applies thread.partner-updated without counting the change as activity", () => {
    const updatedAt = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");
    const event = {
      id: EventId.make("event-partner"),
      threadId: v2ThreadId,
      occurredAt: updatedAt,
      type: "thread.partner-updated",
      payload: { threadId: v2ThreadId, modelPartner: binding(), updatedAt },
    } as const;
    const next = applyOrchestrationV2ProjectionEvent(v2Projection, event);
    expect(next?.thread.modelPartner).toEqual(binding());
    expect(next?.thread.updatedAt).toBe(updatedAt);
    expect(next?.updatedAt).toBe(v2Projection.updatedAt);
    expect(v2Projection.thread.modelPartner).toBeUndefined();
    const cleared = applyOrchestrationV2ProjectionEvent(next, {
      ...event,
      payload: { threadId: v2ThreadId, modelPartner: null, updatedAt },
    });
    expect(cleared?.thread.modelPartner).toBeNull();
  });

  it("reaches clients through the state models entry point", () => {
    expect(viaStateModels).toBe(toThreadModelPartnerBinding);
  });
});

describe("reading a turn for the partner strip", () => {
  const run = (id: string, ordinal: number, userMessageId: string) => ({
    id: RunId.make(id),
    ordinal,
    userMessageId: MessageId.make(userMessageId),
  });
  const sent = (id: string) => ({
    id: MessageId.make(id),
    role: "user" as const,
    createdBy: "user" as const,
  });
  const task = (input: {
    runId: string;
    child: string | null;
    role?: "implementation" | "review";
    status?: OrchestrationV2Subagent["status"];
    origin?: OrchestrationV2Subagent["origin"];
    purpose?: ModelPartnerDelegationPurpose;
  }) => ({
    runId: RunId.make(input.runId),
    origin: input.origin ?? "app_owned",
    childThreadId: input.child === null ? null : ThreadId.make(input.child),
    title: null,
    status: input.status ?? "completed",
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(input.purpose === undefined ? {} : { partnerPurpose: input.purpose }),
  });

  it("names a preset by id or full name in any casing, and refuses a partial name", () => {
    const nightly = preset("nightly", "Night shift");
    expect(matchModelPartnerPreset([nightly], "NIGHTLY")).toBe(nightly);
    expect(matchModelPartnerPreset([nightly], " night shift ")).toBe(nightly);
    expect(matchModelPartnerPreset([nightly], "night")).toBeNull();
    expect(matchModelPartnerPreset([nightly], "")).toBeNull();
  });

  it("lists models wherever the picker has listed any at all, an empty list included", () => {
    const instances = buildModelPartnerAvailableInstances(
      [
        { instanceId: claude, enabled: true, status: "ready" },
        { instanceId: codex, enabled: false },
        { instanceId: ProviderInstanceId.make("loading"), enabled: true, modelsPending: true },
      ],
      new Map([
        [claude, [{ slug: "claude-opus-4-6" }]],
        [codex, []],
        [ProviderInstanceId.make("loading"), []],
      ]),
    );
    expect(instances.get(claude)).toEqual({
      enabled: true,
      status: "ready",
      models: ["claude-opus-4-6"],
      modelsKnown: true,
    });
    // An empty list offers nothing, so every model on that instance reads as missing.
    expect(instances.get(codex)).toEqual({ enabled: false, models: [], modelsKnown: true });
    // One still on its way says nothing yet, so none of its models reads as missing.
    expect(instances.get(ProviderInstanceId.make("loading"))).toEqual({ enabled: true });
    expect(
      checkModelPartnerAvailability({
        partner: { implementer: model(leadSelection), reviewer: null },
        availableInstances: instances,
        leadSelection: null,
      }),
    ).toEqual({
      status: "unavailable",
      missingRoles: [{ role: "implementer", selection: leadSelection, reason: "disabled" }],
      unverifiedRoles: [],
      sameModelWarning: false,
    });
  });

  it("takes a person's turn to run from its first run, through its own wakes and continuations only", () => {
    const wake = (id: string, parentRunId: string, by: "user" | "agent" = "agent") => ({
      ...sent(id),
      createdBy: by,
      delegatedCompletion: {
        parentRunId: RunId.make(parentRunId),
        generation: 1,
        taskIds: [],
      },
    });
    const turn = latestUserTurnRunIds({
      runs: [
        run("run:1", 1, "message:1"),
        run("run:2", 2, "message:2"),
        run("run:3", 3, "wake:1"),
        // A task of the first turn's work finishing late, and a scheduled task's own run.
        run("run:4", 4, "wake:old"),
        run("run:5", 5, "scheduled:1"),
      ],
      messages: [
        sent("message:1"),
        sent("message:2"),
        wake("wake:1", "run:2"),
        wake("wake:old", "run:1"),
        { ...sent("scheduled:1"), scheduledTaskId: ScheduledTaskId.make("task:1") },
      ],
    });
    expect(turn && [...turn].sort()).toEqual(["run:2", "run:3"]);
    expect(latestUserTurnRunIds({ runs: [run("run:1", 1, "wake:9")], messages: [] })).toBeNull();

    // A wake the person never sent continues the turn only from one of its own runs.
    const automatic = (id: string) => ({ ...sent(id), createdBy: "agent" as const });
    const resumed = latestUserTurnRunIds({
      runs: [
        run("run:1", 1, "message:1"),
        run("run:2", 2, "message:2"),
        { ...run("run:3", 3, "wake:1"), manualContinuationOfRunId: RunId.make("run:2") },
        { ...run("run:4", 4, "wake:2"), usageLimitContinuationOfRunId: RunId.make("run:1") },
        { ...run("run:5", 5, "wake:3"), restartContinuationOfRunId: RunId.make("run:3") },
      ],
      messages: [
        sent("message:1"),
        sent("message:2"),
        automatic("wake:1"),
        automatic("wake:2"),
        automatic("wake:3"),
      ],
    });
    expect(resumed && [...resumed].sort()).toEqual(["run:2", "run:3", "run:5"]);
    // A manual continuation arrives as a person-sent message, so it must extend its original root.
    const manualResumed = latestUserTurnRunIds({
      runs: [
        run("run:1", 1, "message:1"),
        run("run:2", 2, "message:2"),
        { ...run("run:3", 3, "continue:1"), manualContinuationOfRunId: RunId.make("run:2") },
      ],
      messages: [sent("message:1"), sent("message:2"), sent("continue:1")],
    });
    expect(manualResumed && [...manualResumed].sort()).toEqual(["run:2", "run:3"]);
  });

  it("keeps the child threads the turn's runs delegated to, with each one's role and partner purpose", () => {
    const remoteEnvironment = EnvironmentId.make("env-laptop");
    const tasks = partnerTurnSubagentsOf(
      [
        task({ runId: "run:old", child: "thread:old", role: "review" }),
        task({
          runId: "run:2",
          child: "thread:impl",
          role: "implementation",
          status: "running",
          purpose: "implement",
        }),
        task({ runId: "run:2", child: null, role: "review" }),
        task({ runId: "run:3", child: "thread:review", role: "review", status: "idle" }),
        task({
          runId: "run:3",
          child: "thread:fix",
          role: "implementation",
          purpose: "implementer_fix",
        }),
        {
          ...task({ runId: "run:3", child: null, role: "review" }),
          remoteChild: {
            environmentId: remoteEnvironment,
            threadId: ThreadId.make("thread:remote"),
            label: "Laptop",
          },
          modelSelection: opus,
        },
      ],
      new Set([RunId.make("run:2"), RunId.make("run:3")]),
    );
    expect(tasks).toEqual([
      {
        threadId: ThreadId.make("thread:impl"),
        role: "implementation",
        status: "running",
        partnerPurpose: "implement",
      },
      // A parked child reads as waiting, as it does everywhere else.
      { threadId: ThreadId.make("thread:review"), role: "review", status: "idle" },
      {
        threadId: ThreadId.make("thread:fix"),
        role: "implementation",
        status: "completed",
        partnerPurpose: "implementer_fix",
      },
      // A task with no child here ran in a linked environment, which the step needs to open it there.
      {
        threadId: ThreadId.make("thread:remote"),
        environmentId: remoteEnvironment,
        role: "review",
        status: "completed",
        modelSelection: opus,
      },
    ]);
    expect(partnerTurnSubagentsOf([], new Set())).toEqual([]);
  });

  it("shows lead_fix only when the lead edits after the partner's own review", () => {
    const reviewerTarget = model(opus);
    const active = binding({ reviewer: reviewerTarget, maxFixRounds: 1 });
    const stepsOf = (
      subagents: PartnerTurnSubagent[],
      turnActivity: Parameters<typeof deriveTurnPartnerProgress>[0]["turnActivity"],
    ) =>
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: active,
          subagents,
          hasCodeChanges: true,
          isTurnRunning: false,
          leadSelection,
          turnActivity,
        }),
      ).map(([id]) => id);

    const partnerReview = subagent("review-partner", "review", "completed", opus);
    const partnerRow = { threadId: ThreadId.make("review-partner") };
    expect(stepsOf([partnerReview], [partnerRow, { fileChange: true }])).toContain("lead_fix");
    expect(stepsOf([partnerReview], [{ fileChange: true }, partnerRow])).not.toContain("lead_fix");
    expect(stepsOf([partnerReview], [partnerRow])).not.toContain("lead_fix");

    // A review by another model followed by edits is not a fix of the partner's review.
    const otherReview = subagent("review-other", "review", "completed", sonnet);
    const otherRow = { threadId: ThreadId.make("review-other") };
    const interleaved = [otherReview, partnerReview];
    const interleavedActivity: Array<PartnerTurnActivity> = [
      otherRow,
      { fileChange: true },
      partnerRow,
    ];
    expect(stepsOf(interleaved, interleavedActivity)).not.toContain("lead_fix");
    expect(stepsOf(interleaved, [...interleavedActivity, { fileChange: true }])).toContain(
      "lead_fix",
    );

    // A server-stamped review anchors even without its model recorded on the task.
    const stamped = subagent("review-stamped", "review", "completed", null, "review");
    expect(
      stepsOf([stamped], [{ threadId: ThreadId.make("review-stamped") }, { fileChange: true }]),
    ).toContain("lead_fix");
  });

  it("sees code changes in the turn's checkpoint, which covers a delegated implementer's edits", () => {
    const turn = new Set([RunId.make("run:2")]);
    expect(
      partnerTurnHasCodeChanges(
        [
          { type: "checkpoint", runId: RunId.make("run:1"), files: [{ path: "a.ts" }] },
          { type: "checkpoint", runId: RunId.make("run:2"), files: [] },
        ],
        turn,
      ),
    ).toBe(false);
    expect(
      partnerTurnHasCodeChanges(
        [
          { type: "assistant_message", runId: RunId.make("run:2") },
          { type: "checkpoint", runId: RunId.make("run:2"), files: [], filesTotal: { count: 2 } },
        ],
        turn,
      ),
    ).toBe(true);
    expect(
      partnerTurnHasCodeChanges([{ type: "file_change", runId: RunId.make("run:2") }], turn),
    ).toBe(true);
  });
});

describe("partnerTurnActivity with lead_fix", () => {
  it("anchors lead_fix on remote review items through remoteChild.threadId as well as local ones", () => {
    const active = binding({ reviewer: model(opus), maxFixRounds: 0 });
    const remoteReviewThread = ThreadId.make("thread:remote-review");
    const localReviewThread = ThreadId.make("thread:local-review");
    const runIds = new Set([RunId.make("run:2")]);
    const rawItems = [
      {
        type: "subagent",
        runId: RunId.make("run:2"),
        childThreadId: null,
        remoteChild: { threadId: remoteReviewThread },
      },
      { type: "file_change", runId: RunId.make("run:2") },
    ] as unknown as Parameters<typeof partnerTurnActivity>[0];
    const activity = partnerTurnActivity(rawItems, runIds);

    const remoteReview = {
      ...subagent("unused-local", "review", "completed", opus, "review"),
      threadId: remoteReviewThread,
    };
    expect(partnerTurnActivity(rawItems, runIds)).toEqual([
      { threadId: remoteReviewThread },
      { fileChange: true },
    ]);
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: active,
          subagents: [remoteReview],
          hasCodeChanges: true,
          isTurnRunning: false,
          turnActivity: activity,
        }),
      ).map(([id]) => id),
    ).toContain("lead_fix");

    const localReview = subagent("thread:local-review", "review", "completed", opus);
    const localItems = [
      { type: "subagent", runId: RunId.make("run:2"), childThreadId: localReviewThread },
      { type: "file_change", runId: RunId.make("run:2") },
    ] as unknown as Parameters<typeof partnerTurnActivity>[0];
    expect(partnerTurnActivity(localItems, runIds)).toEqual([
      { threadId: localReviewThread },
      { fileChange: true },
    ]);
    expect(
      stepStates(
        deriveTurnPartnerProgress({
          activePartner: active,
          subagents: [localReview],
          hasCodeChanges: true,
          isTurnRunning: false,
          turnActivity: partnerTurnActivity(localItems, runIds),
        }),
      ).map(([id]) => id),
    ).toContain("lead_fix");
  });
});

describe("partnerAcceptanceOfSubagents", () => {
  const snapshot = {
    items: [
      {
        id: "R1",
        text: "Edit button clickable",
        origin: "user" as const,
        requiredLevel: "L3" as const,
        status: "pass" as const,
        evidenceLevel: "L3" as const,
        evidenceSource: "reviewer_self" as const,
      },
    ],
    findings: [],
    independentReviewPassed: true,
    updatedAt: "2026-12-25T07:00:00.000Z",
  };

  it("returns the latest review task's stamped snapshot and passes it through partnerTurnSubagentsOf", () => {
    const first = {
      ...subagent("review-1", "review", "completed", opus, "review"),
      partnerAcceptance: snapshot,
    };
    const secondSnapshot = { ...snapshot, independentReviewPassed: false };
    const second = {
      ...subagent("review-2", "review", "completed", opus, "review"),
      partnerAcceptance: secondSnapshot,
    };
    const implementation = {
      ...subagent("impl-1", "implementation", "completed", sonnet, "implement"),
      partnerAcceptance: secondSnapshot, // non-review stamps are ignored by the selector
    };
    expect(partnerAcceptanceOfSubagents([first, implementation])).toEqual(snapshot);
    expect(partnerAcceptanceOfSubagents([first, second])).toEqual(secondSnapshot);
    expect(partnerAcceptanceOfSubagents([implementation])).toBeNull();
    expect(partnerAcceptanceOfSubagents([])).toBeNull();

    const raw = [
      {
        id: NodeId.make("node:r1"),
        threadId: ThreadId.make("thread-p"),
        runId: RunId.make("run:p"),
        parentNodeId: NodeId.make("node:p"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: "codex" as const,
        providerInstanceId: codex,
        providerThreadId: null,
        nativeTaskRef: null,
        childThreadId: ThreadId.make("thread:review-1"),
        model: null,
        status: "completed" as const,
        prompt: "review",
        title: null,
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-25T07:00:00.000Z"),
        partnerPurpose: "review" as const,
        partnerAcceptance: snapshot,
      },
    ];
    const passedThrough = partnerTurnSubagentsOf(raw, new Set([RunId.make("run:p")]));
    expect(passedThrough[0]?.partnerAcceptance).toEqual(snapshot);
    expect(partnerAcceptanceOfSubagents(passedThrough)).toEqual(snapshot);
  });
});

it("partnerAcceptanceOfSubagents picks the latest updatedAt rather than the latest-dispatched task", () => {
  const newerUnmet = {
    items: [],
    findings: [
      {
        summary: "late blocker",
        severity: "blocking" as const,
        dimension: "code" as const,
        status: "open" as const,
      },
    ],
    independentReviewPassed: false,
    reviewVerdict: "changes_needed" as const,
    updatedAt: "2026-12-25T08:10:00.000Z",
  };
  const olderPass = {
    items: [],
    findings: [],
    independentReviewPassed: true,
    reviewVerdict: "pass" as const,
    updatedAt: "2026-12-25T08:05:00.000Z",
  };
  const a = {
    ...subagent("task-A", "review", "completed", opus, "review"),
    partnerAcceptance: newerUnmet,
  };
  const b = {
    ...subagent("task-B", "review", "completed", opus, "review"),
    partnerAcceptance: olderPass,
  };
  expect(partnerAcceptanceOfSubagents([a, b])).toEqual(newerUnmet);
  expect(partnerAcceptanceOfSubagents([b, a])).toEqual(newerUnmet);
});

describe("buildModelPartnerReport", () => {
  const mainThread = ThreadId.make("thread:main");
  const epoch = (ms: number) => DateTime.makeUnsafe(ms);

  const reportRun = (input: {
    id: string;
    threadId?: ThreadId;
    startedMs?: number | null;
    completedMs?: number | null;
    delegatedTaskId?: OrchestrationV2Run["delegatedTaskId"];
  }): OrchestrationV2Run => {
    const start = input.startedMs ?? null;
    return {
      id: RunId.make(input.id),
      threadId: input.threadId ?? mainThread,
      ordinal: 1,
      providerInstanceId: codex,
      modelSelection: leadSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${input.id}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: start === null ? "queued" : input.completedMs == null ? "running" : "completed",
      requestedAt: epoch(start ?? 0),
      startedAt: start === null ? null : epoch(start),
      completedAt: input.completedMs == null ? null : epoch(input.completedMs),
      checkpointId: null,
      contextHandoffId: null,
      ...(input.delegatedTaskId === undefined ? {} : { delegatedTaskId: input.delegatedTaskId }),
    };
  };

  const reportSubagent = (input: {
    id: string;
    runId: string | null;
    childThreadId?: string | null;
    role?: OrchestrationV2Subagent["role"];
    partnerPurpose?: ModelPartnerDelegationPurpose;
    createdBy?: OrchestrationV2Subagent["createdBy"];
    startedMs?: number | null;
    completedMs?: number | null;
  }): OrchestrationV2Subagent => ({
    id: NodeId.make(`node:${input.id}`),
    threadId: mainThread,
    runId: input.runId === null ? null : RunId.make(input.runId),
    parentNodeId: NodeId.make(`node:parent:${input.id}`),
    origin: "app_owned",
    createdBy: input.createdBy ?? "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: codex,
    providerThreadId: null,
    childThreadId: input.childThreadId ? ThreadId.make(input.childThreadId) : null,
    nativeTaskRef: null,
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(input.partnerPurpose === undefined ? {} : { partnerPurpose: input.partnerPurpose }),
    prompt: "task",
    title: null,
    model: null,
    status: "completed",
    result: null,
    startedAt: input.startedMs == null ? null : epoch(input.startedMs),
    completedAt: input.completedMs == null ? null : epoch(input.completedMs),
    updatedAt: epoch(0),
  });

  const reportAttempt = (id: string, runId: string): OrchestrationV2RunAttempt => ({
    id: RunAttemptId.make(`attempt:${id}`),
    runId: RunId.make(runId),
    attemptOrdinal: 1,
    rootNodeId: NodeId.make(`root:${id}`),
    providerInstanceId: codex,
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    providerTurnId: null,
    reason: "initial",
    status: "completed",
    startedAt: epoch(0),
    completedAt: epoch(100),
  });

  const reportTurn = (
    id: string,
    runAttemptId: string | null,
    tokenUsage?: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>,
    ordinal = 1,
    turnTokenUsage?: NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(`turn:${id}`),
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    nodeId: NodeId.make(`node:turn:${id}`),
    runAttemptId: runAttemptId === null ? null : RunAttemptId.make(`attempt:${runAttemptId}`),
    nativeTurnRef: null,
    ordinal,
    status: "completed",
    startedAt: epoch(0),
    completedAt: epoch(100),
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(turnTokenUsage === undefined ? {} : { turnTokenUsage }),
  });

  const roleEntry = (report: ReturnType<typeof buildModelPartnerReport>, role: string) =>
    report.roleBreakdown.find((entry) => entry.role === role);

  it("merges overlapping, nested, and touching intervals by union rather than summing", () => {
    const runs = [
      reportRun({ id: "r-lead", startedMs: 0, completedMs: 100 }),
      reportRun({
        id: "r-impl-a",
        threadId: ThreadId.make("child:a"),
        startedMs: 50,
        completedMs: 150,
      }),
      reportRun({
        id: "r-impl-b",
        threadId: ThreadId.make("child:b"),
        startedMs: 80,
        completedMs: 120,
      }),
      reportRun({
        id: "r-review",
        threadId: ThreadId.make("child:review"),
        startedMs: 150,
        completedMs: 200,
      }),
    ];
    const subagents = [
      reportSubagent({
        id: "s-a",
        runId: "r-lead",
        childThreadId: "child:a",
        partnerPurpose: "implement",
      }),
      reportSubagent({
        id: "s-b",
        runId: "r-lead",
        childThreadId: "child:b",
        partnerPurpose: "implement",
      }),
      reportSubagent({
        id: "s-r",
        runId: "r-lead",
        childThreadId: "child:review",
        partnerPurpose: "review",
      }),
    ];
    const report = buildModelPartnerReport({
      runIds: [RunId.make("r-lead")],
      runs,
      subagents,
      attempts: [],
      providerTurns: [],
    });
    // Implement runs overlap ([50,150] and [80,120]) -> union 100ms, never 140ms.
    expect(roleEntry(report, "implement")).toEqual({
      role: "implement",
      count: 2,
      activeMs: 100,
    });
    expect(roleEntry(report, "review")).toEqual({ role: "review", count: 1, activeMs: 50 });
    // Lead excludes child runs: lead is [0,100] -> 100ms; overall union [0,200] -> 200ms.
    expect(roleEntry(report, "lead")).toEqual({ role: "lead", count: 1, activeMs: 100 });
    expect(report.activeWorkMs).toBe(200);
    expect(report.spanMs).toBe(200);
    expect(report.startedAt).toBe("1970-01-01T00:00:00.000Z");
    expect(report.endedAt).toBe("1970-01-01T00:00:00.200Z");

    // Nested + touching intervals [0,100], [20,40], [100,150] merge to [0,150] = 150ms.
    const touching = buildModelPartnerReport({
      runIds: [RunId.make("n1"), RunId.make("n2"), RunId.make("n3")],
      runs: [
        reportRun({ id: "n1", startedMs: 0, completedMs: 100 }),
        reportRun({ id: "n2", startedMs: 20, completedMs: 40 }),
        reportRun({ id: "n3", startedMs: 100, completedMs: 150 }),
      ],
      subagents: [],
      attempts: [],
      providerTurns: [],
    });
    expect(touching.activeWorkMs).toBe(150);
    expect(touching.spanMs).toBe(150);
  });

  it("handles unfinished runs only when nowMs bounds them and end >= start", () => {
    const unfinished = reportRun({ id: "u1", startedMs: 100, completedMs: null });
    const base = {
      runIds: [RunId.make("u1")],
      runs: [unfinished],
      subagents: [],
      attempts: [],
      providerTurns: [],
    };
    expect(buildModelPartnerReport(base)).toMatchObject({
      activeWorkMs: 0,
      startedAt: DateTime.formatIso(epoch(100)),
      endedAt: null,
      spanMs: null,
    });
    expect(buildModelPartnerReport({ ...base, nowMs: 160 }).activeWorkMs).toBe(60);
    expect(buildModelPartnerReport({ ...base, nowMs: 50 })).toMatchObject({
      activeWorkMs: 0,
      endedAt: null,
      spanMs: null,
    });
    expect(
      buildModelPartnerReport({
        runIds: [],
        runs: [],
        subagents: [],
        attempts: [],
        providerTurns: [],
      }),
    ).toMatchObject({
      startedAt: null,
      endedAt: null,
      spanMs: null,
      activeWorkMs: 0,
    });
  });

  it("separates implement, fix, review, plan, unstamped, and user-created tasks with role unions", () => {
    const subagents = [
      reportSubagent({ id: "p1", runId: "r1", role: "design" }),
      reportSubagent({ id: "p2", runId: "r1", role: "research", partnerPurpose: "plan" }),
      reportSubagent({
        id: "i1",
        runId: "r1",
        role: "implementation",
        partnerPurpose: "implement",
      }),
      reportSubagent({
        id: "f1",
        runId: "r1",
        role: "implementation",
        partnerPurpose: "implementer_fix",
      }),
      reportSubagent({ id: "r1v", runId: "r1", role: "review" }),
      reportSubagent({ id: "r2v", runId: "r1", role: "general", partnerPurpose: "review" }),
      reportSubagent({ id: "u1", runId: "r1", role: "implementation" }),
      reportSubagent({ id: "by-user", runId: "r1", role: "general", createdBy: "user" }),
      // Delegated by a run outside runIds -> excluded everywhere.
      reportSubagent({ id: "other", runId: "r-other", partnerPurpose: "implement" }),
    ];
    const runs = [
      reportRun({ id: "r1", startedMs: 0, completedMs: 500 }),
      reportRun({ id: "r-other", startedMs: 0, completedMs: 900 }),
    ];
    const report = buildModelPartnerReport({
      runIds: [RunId.make("r1")],
      runs,
      subagents,
      attempts: [],
      providerTurns: [],
    });
    expect(report.delegations).toEqual({
      plan: 2,
      implement: 1,
      implementerFix: 1,
      review: 2,
      unstamped: 1,
      userCreated: 1,
    });
    expect(report.roleBreakdown.map((entry) => entry.role)).toEqual([
      "plan",
      "implement",
      "implementer_fix",
      "review",
      "lead",
      "unstamped",
    ]);
    expect(report.review.count).toBe(2);
  });

  it("sums only defined token fields for runIds-linked turns, leaving missing fields and cost null", () => {
    const runs = [reportRun({ id: "r1" }), reportRun({ id: "r-other" })];
    const attempts = [reportAttempt("a1", "r1"), reportAttempt("a-other", "r-other")];
    const base = { runIds: [RunId.make("r1")], runs, subagents: [], attempts };
    const partial = buildModelPartnerReport({
      ...base,
      providerTurns: [
        reportTurn(
          "t1",
          "a1",
          { usedTokens: 100, inputTokens: 60, cachedInputTokens: 20, updatedAt: "x" },
          1,
        ),
        reportTurn("t2", "a1", { usedTokens: 50, inputTokens: 30, updatedAt: "x" }, 2),
        // Turns on other runs or without a runAttemptId must never leak into this turn.
        reportTurn(
          "t3",
          "a-other",
          { usedTokens: 999, inputTokens: 999, outputTokens: 999, updatedAt: "x" },
          1,
        ),
        reportTurn("t4", null, { usedTokens: 888, outputTokens: 888, updatedAt: "x" }, 1),
      ],
    });
    expect(partial.tokens).toEqual({
      totalTokens: 150,
      inputTokens: 90,
      cachedInputTokens: 20,
      outputTokens: null,
      reasoningOutputTokens: null,
      partial: true,
    });
    expect(partial.costUsd).toBeNull();

    const noTurns = buildModelPartnerReport({ ...base, providerTurns: [] });
    expect(noTurns.tokens).toEqual({
      totalTokens: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
    });
    expect(noTurns.costUsd).toBeNull();
  });

  it("computes acceptance criteria, UI-verified counts, and open blockers; defaults without acceptance", () => {
    const acceptance: ModelPartnerAcceptanceSnapshot = {
      items: [
        {
          id: "R1",
          text: "a",
          origin: "user",
          requiredLevel: "L3",
          status: "pass",
          evidenceLevel: "L3",
        },
        {
          id: "R2",
          text: "b",
          origin: "user",
          requiredLevel: "L4",
          status: "pass",
          evidenceLevel: "L4",
        },
        {
          id: "R3",
          text: "c",
          origin: "user",
          requiredLevel: "L2",
          status: "pass",
          evidenceLevel: "L2",
        },
        {
          id: "R4",
          text: "d",
          origin: "user",
          requiredLevel: "L3",
          status: "fail",
          evidenceLevel: "L3",
        },
        { id: "R5", text: "e", origin: "user", requiredLevel: "L1", status: "pending" },
      ],
      findings: [
        { summary: "b1", severity: "blocking", dimension: "code", status: "open" },
        { summary: "b2", severity: "blocking", dimension: "code", status: "open" },
        { summary: "resolved", severity: "blocking", dimension: "code", status: "resolved" },
        { summary: "minor", severity: "non_blocking", dimension: "visual", status: "open" },
      ],
      independentReviewPassed: false,
      reviewVerdict: "changes_needed",
      updatedAt: "2026-12-25T07:00:00.000Z",
    };
    const withAcceptance = buildModelPartnerReport({
      runIds: [],
      runs: [],
      subagents: [],
      attempts: [],
      providerTurns: [],
      acceptance,
    });
    expect(withAcceptance.verifiedCriteria).toBe(3);
    expect(withAcceptance.totalCriteria).toBe(5);
    expect(withAcceptance.uiVerifiedCriteria).toBe(2);
    expect(withAcceptance.review).toEqual({ count: 0, openBlocking: 2, verdict: "changes_needed" });
    expect(withAcceptance.acceptance).toEqual(acceptance);

    const without = buildModelPartnerReport({
      runIds: [],
      runs: [],
      subagents: [],
      attempts: [],
      providerTurns: [],
    });
    expect(without.acceptance).toBeNull();
    expect(without.verifiedCriteria).toBe(0);
    expect(without.totalCriteria).toBe(0);
    expect(without.uiVerifiedCriteria).toBe(0);
    expect(without.review).toEqual({ count: 0, openBlocking: 0, verdict: null });
  });

  it("marks tokens partial when a child has provider turns without tokenUsage, and complete once usage is present", () => {
    const main = reportRun({
      id: "main-run",
      threadId: mainThread,
      startedMs: 0,
      completedMs: 10_000,
    });
    const childRun = reportRun({
      id: "child-run",
      threadId: ThreadId.make("child-thread"),
      startedMs: 1_000,
      completedMs: 8_000,
    });
    const child = reportSubagent({
      id: "child-task",
      runId: "main-run",
      childThreadId: "child-thread",
      partnerPurpose: "implement",
    });
    const attempts = [
      reportAttempt("att-main", "main-run"),
      reportAttempt("att-child", "child-run"),
    ];
    const mainTurn = reportTurn(
      "t-main",
      "att-main",
      {
        usedTokens: 100,
        inputTokens: 60,
        outputTokens: 40,
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
      1,
      {
        usageStatus: "complete",
        usageScope: "main_agent",
        inputTokens: 60,
        outputTokens: 40,
        hasSubagents: false,
      },
    );
    const childTurnNoUsage = reportTurn("t-child-empty", "att-child", undefined);

    const withoutUsage = buildModelPartnerReport({
      runIds: [RunId.make("main-run"), RunId.make("child-run")],
      runs: [main, childRun],
      subagents: [child],
      attempts,
      providerTurns: [mainTurn, childTurnNoUsage],
    });
    expect(withoutUsage.tokens.totalTokens).toBe(100);
    expect(withoutUsage.tokens.partial).toBe(true);

    const withUsage = buildModelPartnerReport({
      runIds: [RunId.make("main-run"), RunId.make("child-run")],
      runs: [main, childRun],
      subagents: [child],
      attempts,
      providerTurns: [
        mainTurn,
        reportTurn(
          "t-child-used",
          "att-child",
          {
            usedTokens: 900,
            inputTokens: 700,
            outputTokens: 200,
            updatedAt: "2026-12-25T00:00:00.000Z",
          },
          1,
          {
            usageStatus: "complete",
            usageScope: "main_agent",
            inputTokens: 700,
            outputTokens: 200,
            hasSubagents: false,
          },
        ),
      ],
    });
    expect(withUsage.tokens.totalTokens).toBe(1000);
    expect(withUsage.tokens.partial).toBeUndefined();
  });

  it("prefers the cumulative turnTokenUsage ledger over the last-snapshot usedTokens", () => {
    const run = reportRun({ id: "run-l", startedMs: 0, completedMs: 1000 });
    const report = buildModelPartnerReport({
      runIds: [RunId.make("run-l")],
      runs: [run],
      subagents: [],
      attempts: [reportAttempt("a-l", "run-l")],
      providerTurns: [
        reportTurn(
          "t-l",
          "a-l",
          { usedTokens: 999, inputTokens: 999, outputTokens: 999, updatedAt: "x" },
          1,
          {
            usageStatus: "complete",
            usageScope: "main_agent",
            inputTokens: 80,
            outputTokens: 20,
            hasSubagents: false,
          },
        ),
      ],
    });
    expect(report.tokens.totalTokens).toBe(100);
    expect(report.tokens.inputTokens).toBe(80);
    expect(report.tokens.outputTokens).toBe(20);
    expect(report.tokens.partial).toBeUndefined();
  });

  it("includes fallback subagent intervals in total active work and marks child token totals partial when unseen", () => {
    const main = reportRun({ id: "main-run", startedMs: 0, completedMs: 10_000 });
    const child = reportSubagent({
      id: "child-task",
      runId: "main-run",
      childThreadId: "child-thread",
      partnerPurpose: "implement",
      startedMs: 5_000,
      completedMs: 30_000,
    });
    // The child thread's runs do not live in this thread's projection (runs contains only main).
    const report = buildModelPartnerReport({
      runIds: [RunId.make("main-run")],
      runs: [main],
      subagents: [child],
      attempts: [],
      providerTurns: [],
    });
    expect(report.activeWorkMs).toBe(30_000);
    expect(report.spanMs).toBe(30_000);
    const implRole = report.roleBreakdown.find((r) => r.role === "implement");
    expect(implRole?.activeMs).toBe(25_000);
    expect(report.tokens.partial).toBe(true);
    expect(report.tokens.totalTokens).toBeNull();
  });

  it("merges server summary only for the matching anchor and never downgrades known tokens to null", () => {
    const run = reportRun({ id: "main-run", startedMs: 0, completedMs: 100 });
    const sub = reportSubagent({ id: "child-sub", runId: "main-run", childThreadId: "child-t" });
    const local = buildModelPartnerReport({
      runIds: [RunId.make("main-run")],
      runs: [run],
      subagents: [sub],
      attempts: [],
      providerTurns: [],
    });
    expect(local.tokens.partial).toBe(true);
    expect("interventionCount" in local).toBe(false);

    const serverTokens: ModelPartnerReportUsage = {
      totalTokens: 500,
      inputTokens: 300,
      cachedInputTokens: 100,
      outputTokens: 200,
      reasoningOutputTokens: 50,
    };
    const summary = (
      overrides: Partial<Parameters<typeof applyModelPartnerReportSummary>[1] & {}> = {},
    ) => ({
      threadId: ThreadId.make("thread-report"),
      anchorRunId: RunId.make("main-run"),
      active: true,
      interventionCount: 3,
      tokens: serverTokens,
      ...overrides,
    });
    const merged = applyModelPartnerReportSummary(local, summary(), RunId.make("main-run"));
    expect(merged.tokens).toEqual(serverTokens);
    expect("partial" in merged.tokens).toBe(false);
    expect(merged.interventionCount).toBe(3);

    // Another turn's summary, an inactive summary or a missing summary leaves the report untouched.
    expect(
      applyModelPartnerReportSummary(
        local,
        summary({ anchorRunId: RunId.make("other-run") }),
        RunId.make("main-run"),
      ),
    ).toBe(local);
    expect(
      applyModelPartnerReportSummary(local, summary({ active: false }), RunId.make("main-run")),
    ).toBe(local);
    expect(applyModelPartnerReportSummary(local, null, RunId.make("main-run"))).toBe(local);

    // A summary with no server token reading still refreshes the intervention count without losing local tokens.
    const localWithTokens = { ...local, tokens: serverTokens };
    const noServerTokens = applyModelPartnerReportSummary(
      localWithTokens,
      summary({ tokens: { ...serverTokens, totalTokens: null } }),
      RunId.make("main-run"),
    );
    expect(noServerTokens.tokens).toBe(serverTokens);
    expect(noServerTokens.interventionCount).toBe(3);
  });
});

describe("acceptance status helpers", () => {
  const base: ModelPartnerAcceptanceSnapshot = {
    items: [],
    findings: [],
    independentReviewPassed: true,
    updatedAt: "2026-12-29T00:00:00.000Z",
  };

  it("rejects pass when redesignRequired is set or any open blocking finding exists", () => {
    expect(isModelPartnerAcceptancePassed(null)).toBe(false);
    expect(isModelPartnerAcceptancePassed(undefined)).toBe(false);
    expect(isModelPartnerRedesignRequired(null)).toBe(false);
    expect(isModelPartnerAcceptancePassed(base)).toBe(true);
    expect(isModelPartnerRedesignRequired(base)).toBe(false);

    const redesign = { ...base, redesignRequired: true };
    expect(isModelPartnerRedesignRequired(redesign)).toBe(true);
    expect(isModelPartnerAcceptancePassed(redesign)).toBe(false);

    expect(
      isModelPartnerAcceptancePassed({
        ...base,
        findings: [
          {
            findingId: "F1",
            summary: "Still broken",
            severity: "blocking" as const,
            dimension: "code" as const,
            status: "open" as const,
          },
        ],
      }),
    ).toBe(false);

    expect(
      isModelPartnerAcceptancePassed({
        ...base,
        findings: [
          {
            findingId: "F1",
            summary: "Fixed",
            severity: "blocking" as const,
            dimension: "code" as const,
            status: "resolved" as const,
          },
          {
            findingId: "F2",
            summary: "Minor note",
            severity: "non_blocking" as const,
            dimension: "code" as const,
            status: "open" as const,
          },
        ],
      }),
    ).toBe(true);
  });

  const advisoryFinding = {
    findingId: "F-low",
    summary: "Prefer a named constant",
    severity: "non_blocking" as const,
    reportedSeverity: "blocking" as const,
    riskTier: "low_cost" as const,
    calibrationReason: "low_cost_advisory" as const,
    dimension: "code" as const,
    status: "open" as const,
  };

  const passItems = [
    {
      id: "R1",
      text: "Works",
      origin: "user" as const,
      requiredLevel: "L2" as const,
      status: "pass" as const,
    },
  ];

  it("treats calibrated low_cost advice as non-blocking and honors calibrated verdict changes", () => {
    expect(isModelPartnerOpenBlocker(advisoryFinding)).toBe(false);
    expect(
      modelPartnerFindingCalibrationBadge({
        severity: "non_blocking",
        reportedSeverity: "blocking",
        calibrationReason: "low_cost_advisory",
      }),
    ).toEqual({ isHighCost: false, calibrationTag: "downgraded_to_advice" });
    expect(
      modelPartnerFindingCalibrationBadge({
        severity: "non_blocking",
        reportedSeverity: "blocking",
      }),
    ).toEqual({ isHighCost: false, calibrationTag: "downgraded_to_advice" });
    expect(
      modelPartnerFindingCalibrationBadge({
        riskTier: "high_cost",
        severity: "blocking",
        calibrationReason: "high_cost_repro",
      }),
    ).toEqual({ isHighCost: true, calibrationTag: "escalated_high_cost" });
    expect(
      modelPartnerFindingCalibrationBadge({
        severity: "blocking",
        calibrationReason: "prior_blocker",
      }),
    ).toEqual({ isHighCost: false, calibrationTag: "still_blocking" });

    const calibratedPass = {
      ...base,
      items: passItems,
      findings: [advisoryFinding],
      independentReviewPassed: true,
      reviewVerdict: "changes_needed" as const,
      calibratedReviewVerdict: "pass" as const,
    };
    expect(effectiveModelPartnerReviewVerdict(calibratedPass)).toBe("pass");
    expect(effectiveModelPartnerReviewVerdict(null)).toBeNull();
    expect(effectiveModelPartnerReviewVerdict({})).toBeNull();
    expect(isModelPartnerVerdictCalibrated(calibratedPass)).toBe(true);
    expect(isModelPartnerVerdictCalibrated(base)).toBe(false);
    expect(isModelPartnerAcceptancePassed(calibratedPass)).toBe(true);

    const report = buildModelPartnerReport({
      runIds: [],
      runs: [],
      subagents: [],
      attempts: [],
      providerTurns: [],
      acceptance: calibratedPass,
    });
    expect(report.review).toEqual({ count: 0, openBlocking: 0, verdict: "pass" });
  });

  it("fails closed on calibrated downgrades, open blockers, mixed risk mismatches, and failing prototypes", () => {
    const openHighCostBlocker = {
      findingId: "F-high",
      summary: "Data loss on concurrent write",
      severity: "blocking" as const,
      reportedSeverity: "non_blocking" as const,
      riskTier: "high_cost" as const,
      calibrationReason: "high_cost_repro" as const,
      dimension: "code" as const,
      status: "open" as const,
    };
    const mixedRiskWithBlocker = {
      ...base,
      items: passItems,
      findings: [advisoryFinding, openHighCostBlocker],
      independentReviewPassed: false,
      reviewVerdict: "pass" as const,
      calibratedReviewVerdict: "changes_needed" as const,
    };
    expect(effectiveModelPartnerReviewVerdict(mixedRiskWithBlocker)).toBe("changes_needed");
    expect(isModelPartnerAcceptancePassed(mixedRiskWithBlocker)).toBe(false);
    expect(
      buildModelPartnerReport({
        runIds: [],
        runs: [],
        subagents: [],
        attempts: [],
        providerTurns: [],
        acceptance: mixedRiskWithBlocker,
      }).review,
    ).toEqual({ count: 0, openBlocking: 1, verdict: "changes_needed" });

    // Stale pass flag with an open calibrated blocker still fails closed.
    expect(
      isModelPartnerAcceptancePassed({
        ...mixedRiskWithBlocker,
        independentReviewPassed: true,
      }),
    ).toBe(false);

    // Unavailable or changes_needed effective verdict fails closed even when independentReviewPassed is true.
    expect(
      isModelPartnerAcceptancePassed({
        ...base,
        reviewVerdict: "unavailable",
      }),
    ).toBe(false);
    expect(
      isModelPartnerAcceptancePassed({
        ...base,
        reviewVerdict: "changes_needed",
        calibratedReviewVerdict: "pass",
        independentReviewPassed: false,
      }),
    ).toBe(false);

    // A failing prototype review never passes, even with a calibrated pass verdict.
    expect(
      isModelPartnerAcceptancePassed({
        ...base,
        items: passItems,
        reviewVerdict: "changes_needed",
        calibratedReviewVerdict: "pass",
        prototypeReview: {
          verdict: "major_mismatch",
          mismatches: [{ blocking: true, description: "Layout broken" }],
          checkedAt: "2026-12-29T00:00:00.000Z",
        },
      }),
    ).toBe(false);
  });
});
