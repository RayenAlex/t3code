import type { ThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";
import { modelSelectionOptionsToRecord } from "@t3tools/shared/model";

const TARGET_JSON_MAX_LENGTH = 300;

const jsonWithoutMarkup = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");

type FallbackTarget = Extract<ThreadModelPartnerBinding["implementer"], { readonly kind: "model" }>;

// Mirrors modelPartnerPrompt's delegateTarget: complete identity, and text can never close a tag.
export function fallbackPromptTargetJson(target: FallbackTarget): string {
  const options = modelSelectionOptionsToRecord(target.selection.options);
  return jsonWithoutMarkup({
    providerInstanceId: target.selection.instanceId,
    model: target.selection.model,
    ...(options === undefined ? {} : { options }),
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
  });
}

/**
 * The single authority deciding whether the preset's fallback policy is usable in a turn.
 * Missing, non-model or oversized targets return null everywhere so the turn falls back to pause.
 */
export function fallbackPromptTarget(partner: ThreadModelPartnerBinding): FallbackTarget | null {
  if (partner.policy?.unavailablePolicy !== "fallback") return null;
  const target = partner.policy.fallbackTarget;
  if (target?.kind !== "model") return null;
  return fallbackPromptTargetJson(target).length <= TARGET_JSON_MAX_LENGTH ? target : null;
}

/** Optional note for `wait`/`lead` only; `fallback` is carried by the non-droppable core rule instead. */
export function modelPartnerUnavailablePolicyNote(partner: ThreadModelPartnerBinding): string {
  switch (partner.policy?.unavailablePolicy) {
    case "wait":
      return "Role limited (wait): use schedule_task to resume the same task only after a reset time stated in the error (budget chain unchanged); if none is stated, pause and report to the user, never poll.";
    case "lead":
      return "Role limited (lead): Lead takes over the remaining work itself without delegating to another subagent model, and tells the user Lead completed it.";
    default:
      return "";
  }
}

/** Implementer-unavailable rule matching the preset unavailable policy; legacy rule when unset or pause/fallback-unusable. */
export function modelPartnerUnavailableImplementRule(
  partner: ThreadModelPartnerBinding,
  legacyRule: string,
): string {
  switch (partner.policy?.unavailablePolicy) {
    case "lead":
      return "Implement: Implementer unavailable (lead policy); Lead handles implementation directly without delegating to another model, and tells the user.";
    case "wait":
      return "Implement: Implementer unavailable (wait policy); resume via schedule_task only if an exact reset time is stated, else pause and report to the user.";
    case "fallback":
      return fallbackPromptTarget(partner) !== null
        ? "Implement: Implementer unavailable (fallback policy); delegate to the fallback target in the rule below."
        : legacyRule;
    default:
      return legacyRule;
  }
}
