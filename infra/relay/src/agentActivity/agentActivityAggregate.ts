// The relay and a host's self-hosted push draw the same card from the same projection.
export {
  agentActivityAggregateExpiresAt as aggregateExpiresAt,
  agentActivityPhasePriority as activityPhasePriority,
  makeAgentActivityAggregateState as makeAggregateState,
  statusForPhase,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "@t3tools/shared/agentAwareness";
