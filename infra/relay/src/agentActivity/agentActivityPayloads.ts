import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  isTerminalAgentActivityPhase,
  MAX_SUMMARY_TEXT_LENGTH,
  sanitizeAgentActivityAggregateRow,
  sanitizeAgentActivityDeepLink,
  truncateText,
} from "@t3tools/shared/agentAwareness";

import type { ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";

// The aggregate card and its limits are shared with hosts that render the same card without the relay.
export {
  agentActivityExpiresAt,
  isExpiredAgentActivityState,
  isTerminalAgentActivityPhase,
  MAX_ACTIVITY_ROWS,
  MAX_AGENT_ACTIVITY_ROW_TTL_MS,
  MAX_SUMMARY_TEXT_LENGTH,
  sanitizeAgentActivityAggregateState,
  truncateText,
} from "@t3tools/shared/agentAwareness";

export function isTerminalPhase(state: Pick<RelayAgentActivityState, "phase">): boolean {
  return isTerminalAgentActivityPhase(state.phase);
}

export function sanitizeApnsNotificationPayload(
  notification: ApnsNotificationPayload,
): ApnsNotificationPayload {
  return {
    ...notification,
    title: truncateText(notification.title, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(notification.body, MAX_SUMMARY_TEXT_LENGTH),
    deepLink: sanitizeAgentActivityDeepLink(notification.deepLink),
  };
}

export function notificationForActivity(
  row: RelayAgentActivityAggregateRow,
): ApnsNotificationPayload {
  const activity = sanitizeAgentActivityAggregateRow(row);
  return sanitizeApnsNotificationPayload({
    title: activity.threadTitle,
    body: `${activity.status}: ${activity.projectTitle}`,
    environmentId: activity.environmentId,
    threadId: activity.threadId,
    deepLink: activity.deepLink,
    phase: activity.phase,
    updatedAt: activity.updatedAt,
  });
}
