import {
  isModelPartnerEligibleThread,
  resolveModelPartnerImplementationPolicy,
  resolveModelPartnerPlanner,
  resolveModelPartnerPolicy,
  type ModelPartnerExecutionPreference,
  type ModelPartnerImplementationPolicy,
  type ModelPartnerPlanningPolicy,
  type ModelPartnerRoleTarget,
  type ResolvedModelPartnerPolicy,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  isSameModelPartnerTarget,
  isSameModelPartnerTargetWithOptions,
  modelSelectionOptionsToRecord,
  type ModelPartnerAvailability,
  type ModelPartnerMissingRole,
  type ModelPartnerRole,
  type ModelPartnerUnavailableReason,
  type ModelPartnerUnverifiedRole,
} from "@t3tools/shared/model";
import {
  fallbackPromptTarget,
  fallbackPromptTargetJson,
  modelPartnerUnavailableImplementRule,
  modelPartnerUnavailablePolicyNote,
} from "./modelPartnerUnavailablePolicyPrompt.ts";

// Leaves room under the handoff budget for three model targets and a full-width focus note.
const MODEL_PARTNER_CONTEXT_MAX_BYTES = 1_800;
const PRESET_NAME_MAX_LENGTH = 80;
const FOCUS_NOTE_MAX_LENGTH = 240;
const FOCUS_LINE_PREFIX = "- Focus: ";
const ELLIPSIS = "…";
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/** One line of plain text: no control characters, and every run of whitespace a single space. */
const singleLine = (text: string): string =>
  text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const escapeText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeAttribute = (value: string): string => escapeText(value).replaceAll('"', "&quot;");

/** JSON whose text cannot open or close a tag, so a model id can never end the context block. */
const jsonWithoutMarkup = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");

const NOT_RUNNING: Record<ModelPartnerUnavailableReason, readonly [why: string, advice: string]> = {
  instance: ["which this environment has no provider for", "Pick another model for that role."],
  disabled: [
    "whose provider is switched off",
    "Turn its provider on, for this project too if it is off there, or pick another model for that role.",
  ],
  "not-ready": [
    "whose provider is signed out, not installed, or unavailable right now",
    "Sign in to its provider or fix it in Settings, or pick another model for that role.",
  ],
  failed: [
    "whose provider failed its last check",
    "Check its provider in Settings, or pick another model for that role.",
  ],
  model: ["a model its provider does not list", "Pick another model for that role."],
  "environment-unchecked": [
    "on an environment this server cannot check the link to",
    "Link that environment again in Settings, or pick a model on this environment for that role.",
  ],
  "environment-unlinked": [
    "on an environment that is not linked here",
    "Link that environment again in Settings, or pick a model on this environment for that role.",
  ],
  "environment-unreachable": [
    "on an environment that did not answer",
    "Link that environment again in Settings, or pick a model on this environment for that role.",
  ],
};

const UNAVAILABLE_REASON_SUMMARY: Record<ModelPartnerUnavailableReason, string> = {
  instance: "provider missing",
  disabled: "provider disabled",
  "not-ready": "provider not ready",
  failed: "provider check failed",
  model: "model not in catalog",
  "environment-unchecked": "environment link unchecked",
  "environment-unlinked": "environment unlinked",
  "environment-unreachable": "environment unreachable",
};

/** Why a partner role cannot run, naming each role's model and what to do about it. */
export function modelPartnerUnavailableMessage(input: {
  readonly name: string;
  readonly missingRoles: ModelPartnerAvailability["missingRoles"];
}): string {
  const advice = new Set<string>();
  const wanted = input.missingRoles
    .map(({ role, selection, environmentId, reason }) => {
      const guidance = reason === undefined ? undefined : NOT_RUNNING[reason];
      if (guidance !== undefined) advice.add(guidance[1]);
      const where = environmentId === undefined ? "" : ` on environment ${environmentId}`;
      return `${role} ${selection.instanceId}/${selection.model}${where}, ${
        guidance?.[0] ?? "which is not available"
      }`;
    })
    .join(" and ");
  const fix =
    advice.size === 0
      ? "Turn its provider on or pick another model for that role."
      : [...advice].join(" ");
  return `Model partner "${singleLine(input.name)}" needs ${wanted}. ${fix} Then send the message again.`;
}

export type ModelPartnerTurnContext =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string };

const fits = (escaped: string, free: number): boolean => byteLength(escaped) <= free;

/** `text` as escaped, or its longest prefix, by code points, that stays within `free` bytes. */
function clipToFreeBytes(text: string, free: number, escape: (value: string) => string): string {
  const escaped = escape(text);
  if (fits(escaped, free)) return escaped;
  const points = Array.from(text);
  for (let kept = points.length - 1; kept > 0; kept -= 1) {
    const clipped = escape(points.slice(0, kept).join("") + ELLIPSIS);
    if (fits(clipped, free)) return clipped;
  }
  return "";
}

function delegateTarget(
  target: Extract<ModelPartnerRoleTarget, { readonly kind: "model" }>,
): string {
  const options = modelSelectionOptionsToRecord(target.selection.options);
  return jsonWithoutMarkup({
    providerInstanceId: target.selection.instanceId,
    model: target.selection.model,
    ...(options === undefined ? {} : { options }),
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
  });
}

function unavailableTargetLine(
  target: Extract<ModelPartnerRoleTarget, { readonly kind: "model" }>,
  missing: ModelPartnerMissingRole,
  advice = "do not delegate or substitute",
): string {
  const reason =
    missing.reason === undefined ? "unavailable" : UNAVAILABLE_REASON_SUMMARY[missing.reason];
  return `UNAVAILABLE (${reason}) for ${delegateTarget(target)}; ${advice}`;
}

function formatPlannerLine(
  planner: ModelPartnerRoleTarget,
  missing: ModelPartnerMissingRole | undefined,
): string {
  if (planner.kind === "lead") return "- Planner: current lead model";
  if (missing !== undefined) return `- Planner: ${unavailableTargetLine(planner, missing)}`;
  return `- Planner: delegate_task(role="research"|"design", interactionMode="plan", target=${delegateTarget(planner)})`;
}

function formatImplementerLine(
  implementer: ModelPartnerRoleTarget,
  policy: ModelPartnerImplementationPolicy,
  missing: ModelPartnerMissingRole | undefined,
  planMode: boolean,
  unavailablePolicy?: "pause" | "wait" | "lead" | "fallback",
): string {
  if (implementer.kind === "lead") return "- Implementer: current lead model";
  if (missing !== undefined) {
    const advice =
      unavailablePolicy === "fallback" ||
      unavailablePolicy === "lead" ||
      unavailablePolicy === "wait"
        ? `apply ${unavailablePolicy} policy below`
        : undefined;
    return `- Implementer: ${unavailableTargetLine(implementer, missing, advice)}`;
  }
  if (planMode) {
    return `- Implementer: ${delegateTarget(implementer)} [policy: ${policy}; inactive in plan mode]`;
  }
  return `- Implementer: delegate_task(role="implementation", target=${delegateTarget(implementer)}) [policy: ${policy}]`;
}

function formatReviewerLine(
  reviewer: ModelPartnerRoleTarget | null,
  missing: ModelPartnerMissingRole | undefined,
  planMode: boolean,
): string {
  if (reviewer === null) return "- Reviewer: none";
  if (reviewer.kind === "lead") {
    return "- Reviewer: current lead model (self-review only, not independent)";
  }
  if (missing !== undefined) return `- Reviewer: ${unavailableTargetLine(reviewer, missing)}`;
  if (planMode) {
    return `- Reviewer: ${delegateTarget(reviewer)} [inactive in plan mode]`;
  }
  return `- Reviewer: delegate_task(role="review", target=${delegateTarget(reviewer)})`;
}

const PLAN_RULES: Record<ModelPartnerPlanningPolicy, string> = {
  smart:
    "Plan (smart): Q&A, UI prototypes stay with Lead. Delegate unclear causes/design disputes to read-only Planner.",
  always:
    "Plan (always): delegate Planner (read-only) before substantive development; user instructions override.",
  manual: "Plan (manual): delegate Planner only when the user asks; otherwise plan directly.",
};

const LOCAL_EDIT_SCOPE: Record<ModelPartnerExecutionPreference, string> = {
  speed: "local edits cheaper than handoff",
  balanced: "small local edits",
  quota: "tiny residuals",
};

function smartImplementationRule(preference: ModelPartnerExecutionPreference, available: boolean) {
  const local = `Lead only for diagnosed low-risk ${LOCAL_EDIT_SCOPE[preference]}`;
  const route = available
    ? "else delegate before edits with tests, even one risky line. Keep owner."
    : "else report Implementer unavailable and stop/wait without substitution.";
  return `Implement (smart): ${local}; ${route}`;
}

/** The caps the policy sets, beside the fix rounds: `reviews`, `leadFix` and `stalled` name what each caps. */
function reviewBudgetTags(budget: ResolvedModelPartnerPolicy): string {
  return (
    (budget.maxReviewRounds === null ? "" : `, reviews<=${budget.maxReviewRounds}`) +
    (budget.maxLeadFixRounds === null ? "" : `, leadFix<=${budget.maxLeadFixRounds}`) +
    (budget.maxStalledRounds === null ? "" : `, stalled<=${budget.maxStalledRounds}`)
  );
}

/** The server refuses delegations past `fix` and `reviews`; `leadFix` and `stalled` bind the Lead's conduct. */
function reviewBudgetNotes(budget: ResolvedModelPartnerPolicy): {
  readonly enforced: string | undefined;
  readonly conduct: string | undefined;
} {
  const conduct = [
    ...(budget.maxLeadFixRounds === null
      ? []
      : [`Lead takes over small fixes for at most ${budget.maxLeadFixRounds} rounds`]),
    ...(budget.maxStalledRounds === null
      ? []
      : [
          `after ${budget.maxStalledRounds} stalled rounds on one issue, stop and report the remaining risk, never marking failing work accepted`,
        ]),
  ];
  return {
    enforced:
      budget.maxReviewRounds === null
        ? undefined
        : "; the fix and review caps are server-enforced: never claim a review that did not run",
    conduct: conduct.length === 0 ? undefined : `; ${conduct.join("; ")}`,
  };
}

const PROTOTYPE_VISUAL_NOTE =
  "Prototype check: missing sections or dead/clipped controls block; major layout change needs reason; small spacing/type diffs are minor; report prototypeReview via t3_partner_task.";

type Rules = ReadonlyArray<string>;

/** A rule clause the byte budget can do without: `at` is the core rule it extends. */
interface OptionalNote {
  readonly at: number;
  readonly text: string;
  /** `clauses` continue the rule's last sentence; `sentence` starts another; `rule` stands before the last rule. */
  readonly kind: "clauses" | "sentence" | "rule";
}

function extendRule(note: OptionalNote, rules: Rules): Rules {
  if (note.kind === "rule") {
    const last = rules.at(-1);
    return last === undefined ? rules : [...rules.slice(0, -1), note.text, last];
  }
  return rules.map((rule, at) => {
    if (at !== note.at) return rule;
    return note.kind === "clauses" ? `${rule.slice(0, -1)}${note.text}.` : `${rule} ${note.text}`;
  });
}

/**
 * The instructions a turn follows to run with a model partner, never longer than 1,800 bytes:
 * empty unless the thread is one a person drives with T3's own tools. Everything that comes from
 * the preset is escaped and shortened to fit, and a partner whose roles alone do not fit is
 * refused rather than sent a block a model id could end.
 */
export function buildModelPartnerTurnContext(input: {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    | "lineage"
    | "delegatedFrom"
    | "launchedFrom"
    | "workflowRun"
    | "modelPartner"
    | "interactionMode"
  >;
  readonly hasT3Mcp: boolean;
  readonly isGuestShared: boolean;
  readonly unavailableRoles?: ModelPartnerAvailability["missingRoles"] | undefined;
  readonly unverifiedRoles?: ModelPartnerAvailability["unverifiedRoles"] | undefined;
  /** The model this turn runs on, to tell a Planner that is that same model from an independent one. */
  readonly leadSelection?: ModelSelection | undefined;
}): ModelPartnerTurnContext {
  const partner = input.thread.modelPartner;
  if (
    partner == null ||
    !input.hasT3Mcp ||
    !isModelPartnerEligibleThread(input.thread) ||
    input.isGuestShared
  ) {
    return { ok: true, text: "" };
  }
  const unavailableByRole = new Map<ModelPartnerRole, ModelPartnerMissingRole>(
    (input.unavailableRoles ?? []).map((missing) => [missing.role, missing] as const),
  );
  const unverifiedByRole = new Map<ModelPartnerRole, ModelPartnerUnverifiedRole>(
    (input.unverifiedRoles ?? []).map((unverified) => [unverified.role, unverified] as const),
  );
  const planner = resolveModelPartnerPlanner(partner);
  const implementer = partner.implementer;
  const reviewer = partner.reviewer;
  const policy = resolveModelPartnerImplementationPolicy(partner);
  const budget = resolveModelPartnerPolicy(partner);
  const plannerMissing = unavailableByRole.get("planner");
  const implementerMissing = unavailableByRole.get("implementer");
  const reviewerMissing = unavailableByRole.get("reviewer");
  const plannerUnverified = unverifiedByRole.get("planner");
  const implementerUnverified = unverifiedByRole.get("implementer");
  const reviewerUnverified = unverifiedByRole.get("reviewer");
  const planMode = input.thread.interactionMode === "plan";

  const activeUnverifiedRoles = [
    ...(planner.kind === "model" && plannerMissing === undefined && plannerUnverified !== undefined
      ? ["Planner"]
      : []),
    ...(!planMode &&
    implementer.kind === "model" &&
    implementerMissing === undefined &&
    implementerUnverified !== undefined
      ? ["Implementer"]
      : []),
    ...(!planMode &&
    reviewer !== null &&
    reviewer.kind === "model" &&
    reviewerMissing === undefined &&
    reviewerUnverified !== undefined
      ? ["Reviewer"]
      : []),
  ];

  const promptFallback = fallbackPromptTarget(partner);
  const settings = [
    "- Lead: you (requirements, prototypes, decisions, acceptance)",
    formatPlannerLine(planner, plannerMissing),
    formatImplementerLine(
      implementer,
      policy,
      implementerMissing,
      planMode,
      budget.unavailablePolicy,
    ),
    formatReviewerLine(reviewer, reviewerMissing, planMode),
    ...(activeUnverifiedRoles.length === 0
      ? []
      : [
          promptFallback !== null
            ? `- Remote catalog unverified (${activeUnverifiedRoles.join(", ")}): check orchestrator_capabilities before delegating; if implementer limited, apply the fallback rule below.`
            : `- Remote catalog unverified (${activeUnverifiedRoles.join(", ")}): check orchestrator_capabilities before delegating; do not substitute if unavailable.`,
        ]),
  ];
  const render = (preset: string, focus: string, rules: Rules) =>
    [
      `<t3_model_partner preset="${preset}">`,
      ...settings,
      ...(focus === "" ? [] : [`${FOCUS_LINE_PREFIX}${focus}`]),
      ...(rules.length === 0
        ? []
        : ["Rules:", ...rules.map((rule, index) => `${index + 1}. ${rule}`)]),
      "</t3_model_partner>",
    ].join("\n");
  let rules: Rules = [];
  const plannerIsLead =
    planner.kind === "model" &&
    plannerMissing === undefined &&
    input.leadSelection !== undefined &&
    isSameModelPartnerTargetWithOptions(planner, { kind: "lead" }, input.leadSelection);
  if (planMode) {
    if (plannerIsLead) {
      settings.unshift(
        "Plan mode is active: plan directly without delegating implementation; Planner is this model.",
      );
    } else if (planner.kind === "model" && plannerMissing === undefined) {
      settings.unshift(
        'Plan mode is active: you may delegate read-only research (role="research") or architecture design (role="design") to Planner; never delegate implementation.',
      );
    } else if (planner.kind === "model") {
      settings.unshift(
        "Plan mode is active: plan directly without delegating implementation. Planner is unavailable; inform the user if specialist planning is needed instead of silently substituting another model.",
      );
    } else {
      settings.unshift(
        "Plan mode is active: plan directly without delegating implementation, designing the work for this partner split.",
      );
    }
  } else {
    if (reviewer !== null) {
      settings.push(
        `- Review: ${partner.reviewTrigger}, fix<=${partner.maxFixRounds}` +
          reviewBudgetTags(budget),
      );
    }
    const planRule =
      planner.kind !== "model"
        ? "Q&A, lookups, UI prototypes: handle directly."
        : plannerMissing !== undefined
          ? "Plan: Planner is unavailable; handle directly or inform user if specialist planning is needed."
          : plannerIsLead
            ? "Plan: Planner is this model; plan directly, not as an independent Planner, unless the user asks."
            : partner.policy !== undefined
              ? PLAN_RULES[budget.planningPolicy]
              : "Plan: delegate unclear causes/design to read-only Planner. Lead handles Q&A/prototypes.";
    const smartDispatch =
      policy === "smart" && implementer.kind === "model" && implementerMissing === undefined;
    const sameImplementerModel =
      smartDispatch &&
      isSameModelPartnerTarget(implementer, { kind: "lead" }, input.leadSelection ?? null);
    const implementRule =
      implementer.kind === "lead"
        ? "Implement: Lead edits directly."
        : implementerMissing !== undefined
          ? modelPartnerUnavailableImplementRule(
              partner,
              policy === "always"
                ? "Implement (always): Implementer is unavailable; do not delegate or substitute; inform the user and stop/wait unless explicitly overridden."
                : policy === "smart"
                  ? smartImplementationRule(budget.executionPreference, false)
                  : "Implement (manual): Lead edits directly by default; if asked to delegate, report Implementer unavailable instead of substituting.",
            )
          : policy === "smart"
            ? smartImplementationRule(budget.executionPreference, true)
            : policy === "always"
              ? "Implement (always): delegate substantive code edits to Implementer; Lead coordinates and inspects."
              : "Implement (manual): Lead edits directly by default; delegate to Implementer only when explicitly asked.";
    const reviewNotes = reviewBudgetNotes(budget);
    const reviewRule =
      reviewer === null
        ? "Review: Lead inspects actual changes and verification evidence."
        : reviewer.kind === "lead"
          ? "Review: Lead self-reviews actual changes per trigger; never claim independent review of own edits."
          : reviewerMissing !== undefined
            ? "Review: Reviewer is unavailable; do not delegate review or substitute; Lead inspects changes and informs the user independent review did not run."
            : 'Review: fresh delegate_task(role="review") per trigger (brief+diff); ' +
              (partner.maxFixRounds === 0
                ? "report blocking findings only (0 fix rounds)."
                : `owner fixes blockers (≤${partner.maxFixRounds}); Lead: tiny low-risk unpinned fixes only.`);
    const batchGateSuffix = " Lead gates batches before review.";
    const canGateBatches =
      implementer.kind === "model" &&
      implementerMissing === undefined &&
      reviewer !== null &&
      reviewer.kind === "model" &&
      reviewerMissing === undefined;
    const baseImplementRule = sameImplementerModel
      ? `${implementRule} Same model: Lead verifies differently.`
      : implementRule;
    const fallbackRule =
      promptFallback !== null
        ? `On implementer limit/unavailable (fallback): delegate with role="implementation" to target=${fallbackPromptTargetJson(promptFallback)} in place of the implementer, and report that the fallback model was used.`
        : null;
    const overrideRule =
      promptFallback !== null
        ? "Override: user instructions win; implementer fallback per policy allowed; never substitute review or other roles."
        : "Override: user instructions win; never substitute an unavailable role; wait if needed.";
    const buildRules = (implRule: string): Rules => [
      planRule,
      implRule,
      ...(fallbackRule !== null ? [fallbackRule] : []),
      reviewRule,
      overrideRule,
    ];
    const baseRules = buildRules(baseImplementRule);
    const gatedRules = canGateBatches
      ? buildRules(
          sameImplementerModel
            ? `${implementRule}${batchGateSuffix} Same model: Lead verifies differently.`
            : `${implementRule}${batchGateSuffix}`,
        )
      : null;
    rules =
      gatedRules !== null &&
      byteLength(render("", "", gatedRules)) <= MODEL_PARTNER_CONTEXT_MAX_BYTES
        ? gatedRules
        : baseRules;
    const reviewIndex = fallbackRule === null ? 2 : 3;
    const overrideIndex = reviewIndex + 1;
    // A partner with no role to delegate to has no marker a delegation could pass.
    const markerNote = settings.some((line) => line.includes("delegate_task("))
      ? "Omit partnerInitiated for partner work; false if user-asked."
      : undefined;
    const dimensionNote =
      partner.policy !== undefined &&
      reviewer !== null &&
      reviewer.kind === "model" &&
      reviewerMissing === undefined
        ? `; review dimensions: ${budget.reviewDimensions.join("/")}; track acceptance via t3_partner_task`
        : undefined;
    const planExtraNote =
      partner.policy !== undefined &&
      planner.kind === "model" &&
      !plannerIsLead &&
      budget.planningPolicy === "smart"
        ? "Fixes that keep failing and cross-module, migration or permission work warrant it too."
        : undefined;
    const batchPlanNote =
      partner.policy !== undefined &&
      implementer.kind === "model" &&
      implementerMissing === undefined
        ? "Lead/Planner own plan and invariants. Send one narrow slice per batch. Verify each before the next."
        : undefined;
    const reviewConvergenceNote =
      partner.policy !== undefined &&
      reviewer !== null &&
      reviewer.kind === "model" &&
      reviewerMissing === undefined
        ? "Review merged diff; recheck old findings/regressions first; on redesignRequired, revisit design."
        : undefined;
    const rateLimitPolicyNote =
      partner.policy?.unavailablePolicy === undefined
        ? undefined
        : "After a role model hits a rate limit, follow unavailablePolicy and the server error recovery guidance instead of retrying that role blindly.";
    const unavailableNote = modelPartnerUnavailablePolicyNote(partner);
    const prototypeVisualNote = budget.reviewDimensions.includes("visual")
      ? PROTOTYPE_VISUAL_NOTE
      : undefined;
    const calibrationNote =
      partner.policy !== undefined &&
      reviewer !== null &&
      reviewer.kind === "model" &&
      reviewerMissing === undefined
        ? "Brief reviewers to use riskTier. high_cost needs reproduction. low_cost is advisory."
        : undefined;
    const notes: ReadonlyArray<OptionalNote | undefined> = [
      // Lower indexes drop first: `withNotes` keeps the tail of this list when bytes run short.
      calibrationNote === undefined
        ? undefined
        : { at: reviewIndex, kind: "sentence", text: calibrationNote },
      planExtraNote === undefined ? undefined : { at: 0, kind: "sentence", text: planExtraNote },
      rateLimitPolicyNote === undefined
        ? undefined
        : { at: overrideIndex, kind: "sentence", text: rateLimitPolicyNote },
      batchPlanNote === undefined ? undefined : { at: 0, kind: "sentence", text: batchPlanNote },
      smartDispatch
        ? {
            at: 1,
            kind: "sentence",
            text: "Size whole task. Parallel only for independent disjoint writes.",
          }
        : undefined,
      smartDispatch && !sameImplementerModel
        ? { at: 1, kind: "sentence", text: "Lead tests a counterexample." }
        : undefined,
      reviewConvergenceNote === undefined
        ? undefined
        : { at: reviewIndex, kind: "sentence", text: reviewConvergenceNote },
      dimensionNote === undefined
        ? undefined
        : { at: reviewIndex, kind: "clauses", text: dimensionNote },
      prototypeVisualNote === undefined
        ? undefined
        : { at: reviewIndex, kind: "sentence", text: prototypeVisualNote },
      markerNote === undefined ? undefined : { at: 0, kind: "rule", text: markerNote },
      reviewNotes.conduct === undefined
        ? undefined
        : { at: reviewIndex, kind: "clauses", text: reviewNotes.conduct },
      unavailableNote === "" ? undefined : { at: 1, kind: "sentence", text: unavailableNote },
      reviewNotes.enforced === undefined
        ? undefined
        : { at: reviewIndex, kind: "clauses", text: reviewNotes.enforced },
    ];
    const optionalNotes = notes.filter((note): note is OptionalNote => note !== undefined);
    const withNotes = (kept: number): Rules =>
      optionalNotes
        .slice(optionalNotes.length - kept)
        .reduce((extended, note) => extendRule(note, extended), rules);
    // The name and focus note are the user's own words: a note takes only the room they leave.
    const reserved =
      byteLength(escapeAttribute(singleLine(partner.name))) +
      (partner.focusNote === undefined
        ? 0
        : byteLength(`\n${FOCUS_LINE_PREFIX}${escapeText(singleLine(partner.focusNote))}`));
    let kept = optionalNotes.length;
    while (
      kept > 0 &&
      byteLength(render("", "", withNotes(kept))) + reserved > MODEL_PARTNER_CONTEXT_MAX_BYTES
    ) {
      kept -= 1;
    }
    rules = withNotes(kept);
  }

  const rolesBytes = byteLength(render("", "", rules));
  if (rolesBytes > MODEL_PARTNER_CONTEXT_MAX_BYTES) {
    return {
      ok: false,
      message: `Model partner "${singleLine(partner.name)}" names models whose ids are too long to describe in a turn. Shorten the model or provider names in this partner, then send the message again.`,
    };
  }
  // A long name or note shrinks first; the roles and rules are what the turn runs by.
  const preset = clipToFreeBytes(
    Array.from(singleLine(partner.name)).slice(0, PRESET_NAME_MAX_LENGTH).join(""),
    MODEL_PARTNER_CONTEXT_MAX_BYTES - rolesBytes,
    escapeAttribute,
  );
  const focus = clipToFreeBytes(
    Array.from(singleLine(partner.focusNote ?? ""))
      .slice(0, FOCUS_NOTE_MAX_LENGTH)
      .join(""),
    MODEL_PARTNER_CONTEXT_MAX_BYTES -
      byteLength(render(preset, "", rules)) -
      byteLength(`\n${FOCUS_LINE_PREFIX}`),
    escapeText,
  );
  return { ok: true, text: render(preset, focus, rules) };
}
