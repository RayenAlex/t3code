import {
  isModelPartnerEligibleThread,
  resolveModelPartnerImplementationPolicy,
  resolveModelPartnerPlanner,
  type ModelPartnerImplementationPolicy,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  modelSelectionOptionsToRecord,
  type ModelPartnerAvailability,
  type ModelPartnerMissingRole,
  type ModelPartnerRole,
  type ModelPartnerUnavailableReason,
  type ModelPartnerUnverifiedRole,
} from "@t3tools/shared/model";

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
): string {
  const reason =
    missing.reason === undefined ? "unavailable" : UNAVAILABLE_REASON_SUMMARY[missing.reason];
  return `UNAVAILABLE (${reason}) for ${delegateTarget(target)}; do not delegate or substitute`;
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
): string {
  if (implementer.kind === "lead") return "- Implementer: current lead model";
  if (missing !== undefined) return `- Implementer: ${unavailableTargetLine(implementer, missing)}`;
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

  const settings = [
    "- Lead: current model (owns requirements, prototypes, decisions, acceptance)",
    formatPlannerLine(planner, plannerMissing),
    formatImplementerLine(implementer, policy, implementerMissing, planMode),
    formatReviewerLine(reviewer, reviewerMissing, planMode),
    ...(activeUnverifiedRoles.length === 0
      ? []
      : [
          `- Remote catalog unverified (${activeUnverifiedRoles.join(", ")}): check orchestrator_capabilities before delegating; do not substitute if unavailable.`,
        ]),
  ];
  let rules: ReadonlyArray<string> = [];
  if (planMode) {
    if (planner.kind === "model" && plannerMissing === undefined) {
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
      settings.push(`- Review: ${partner.reviewTrigger}, fix<=${partner.maxFixRounds}`);
    }
    const planRule =
      planner.kind === "model"
        ? plannerMissing === undefined
          ? "Plan: delegate unresolved design/root-cause research or explicit planning to Planner (read-only); keep Q&A and UI prototypes with Lead."
          : "Plan: Planner is unavailable; handle directly or inform user if specialist planning is needed."
        : "Q&A, lookups, UI prototypes: handle directly.";
    const implementRule =
      implementer.kind === "lead"
        ? "Implement: Lead edits directly."
        : implementerMissing !== undefined
          ? policy === "always"
            ? "Implement (always): Implementer is unavailable; do not delegate or substitute; inform the user and stop/wait unless explicitly overridden."
            : policy === "smart"
              ? "Implement (smart): Lead edits small/local work (1-5 files, residuals); for larger edits do not delegate or substitute; report Implementer unavailable and stop/wait."
              : "Implement (manual): Lead edits directly by default; if asked to delegate, report Implementer unavailable instead of substituting."
          : policy === "smart"
            ? "Implement (smart): Lead edits small/local work (1-5 files, UI tweaks, residuals); delegate larger bounded work once scope/acceptance are clear (not by default); continuations keep their implementer."
            : policy === "always"
              ? "Implement (always): delegate substantive code edits to Implementer; Lead coordinates and inspects."
              : "Implement (manual): Lead edits directly by default; delegate to Implementer only when explicitly asked.";
    const reviewRule =
      reviewer === null
        ? "Review: Lead inspects actual changes and verification evidence."
        : reviewer.kind === "lead"
          ? "Review: Lead self-reviews actual changes per trigger; never claim independent review of own edits."
          : reviewerMissing !== undefined
            ? "Review: Reviewer is unavailable; do not delegate review or substitute; Lead inspects changes and informs the user independent review did not run."
            : partner.maxFixRounds === 0
              ? 'Review: fresh delegate_task(role="review") per trigger (brief+diff); report blocking findings only (0 fix rounds).'
              : `Review: fresh delegate_task(role="review") per trigger (brief+diff); send blockers to responsible implementer (max ${partner.maxFixRounds} rounds); Lead may close tiny residuals unless pinned.`;
    const overrideRule =
      "Override: user instructions win; never substitute an unavailable role; report it and stop/wait if needed.";
    rules = [planRule, implementRule, reviewRule, overrideRule];
  }

  const render = (preset: string, focus: string) =>
    [
      `<t3_model_partner preset="${preset}">`,
      ...settings,
      ...(focus === "" ? [] : [`${FOCUS_LINE_PREFIX}${focus}`]),
      ...(rules.length === 0
        ? []
        : ["Rules:", ...rules.map((rule, index) => `${index + 1}. ${rule}`)]),
      "</t3_model_partner>",
    ].join("\n");
  const rolesBytes = byteLength(render("", ""));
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
      byteLength(render(preset, "")) -
      byteLength(`\n${FOCUS_LINE_PREFIX}`),
    escapeText,
  );
  return { ok: true, text: render(preset, focus) };
}
