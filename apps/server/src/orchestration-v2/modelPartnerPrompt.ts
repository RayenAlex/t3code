import {
  isModelPartnerEligibleThread,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type {
  ModelPartnerAvailability,
  ModelPartnerUnavailableReason,
} from "@t3tools/shared/model";

// Leaves room under the handoff budget for two long targets and a full-width focus note.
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

/** Why a turn did not start, naming each role's model and what to do about it. */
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
  return jsonWithoutMarkup({
    providerInstanceId: target.selection.instanceId,
    model: target.selection.model,
    ...(target.selection.options === undefined ? {} : { options: target.selection.options }),
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
  });
}

function roleTarget(target: ModelPartnerRoleTarget, role: "implementation" | "review"): string {
  return target.kind === "lead"
    ? "current lead model"
    : `delegate_task(role="${role}", target=${delegateTarget(target)})`;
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
  const reviewer = partner.reviewer;
  const settings = [
    `- Implementer: ${roleTarget(partner.implementer, "implementation")}`,
    reviewer === null ? "- Reviewer: none" : `- Reviewer: ${roleTarget(reviewer, "review")}`,
  ];
  let rules: ReadonlyArray<string> = [];
  if (input.thread.interactionMode === "plan") {
    settings.unshift(
      "Plan mode is active: keep planning solo, without delegating implementation yet, and design the work for this partner split.",
    );
  } else {
    settings.push(`- Review trigger: ${partner.reviewTrigger}`);
    settings.push(`- Max fix rounds: ${partner.maxFixRounds}`);
    rules = [
      "Pure Q&A, explanations, or read-only lookups: answer directly without delegating.",
      reviewer === null
        ? "Substantive work: delegate implementation (if separate) and inspect the result before reporting it done."
        : 'Substantive work: delegate implementation (if separate), inspect the result, then run a fresh delegate_task(role="review") per the review trigger, passing the original brief and the changed files/diff.',
      ...(reviewer === null
        ? []
        : [
            `Blocking review findings: send fixes to the Implementer (max ${partner.maxFixRounds} rounds) and re-check only the reported issues.`,
          ]),
      "Explicit user instructions in this message override this preset. Never silently substitute another model if a partner target is unavailable; report the error and stop.",
    ];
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
    MODEL_PARTNER_CONTEXT_MAX_BYTES - byteLength(render(preset, FOCUS_LINE_PREFIX)),
    escapeText,
  );
  return { ok: true, text: render(preset, focus) };
}
