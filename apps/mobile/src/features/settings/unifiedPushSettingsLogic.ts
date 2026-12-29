import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushDeliveryErrorCode, UnifiedPushStatus } from "@t3tools/contracts/rpc";
import { dedupeEnvironmentIds } from "@t3tools/client-runtime/state/server";
import { msg, type Msg } from "gt-react-native";

import { requestUnifiedPushSync } from "../agent-awareness/unifiedPushRegistration";

export const DELIVERY_ERROR: Record<UnifiedPushDeliveryErrorCode, string | Msg> = {
  invalid_endpoint: msg`The push app gave an endpoint the server cannot use.`,
  endpoint_not_allowed: msg`The server does not allow that push server.`,
  not_registered: msg`This device is not registered with the server.`,
  endpoint_expired: msg`The push endpoint expired. Register again.`,
  unauthorized: msg`The push server rejected this device.`,
  rate_limited: msg`The push server is limiting how fast this device gets messages.`,
  timeout: msg`The server timed out contacting the push server.`,
  network_error: msg`The server could not reach the push server.`,
  http_error: msg`The push server answered with an error.`,
  storage_error: msg`The server could not save this device.`,
  registration_limit: msg`This account has reached its device limit on the server.`,
};

export const UNIFIED_PUSH_TEST_NOT_SENT_TITLE = msg`Test notification not sent`;

const TEST_SENT_TITLE = msg`Test notification sent`;
const TEST_DELIVERED_BODY = msg`The push server took it. Check this phone's notifications in a moment.`;

export interface UnifiedPushTestOutcome {
  readonly sent: boolean;
  readonly title: string | Msg;
  readonly body: string | Msg;
}

export function unifiedPushTestOutcome(status: UnifiedPushStatus): UnifiedPushTestOutcome {
  if (status.registered && status.lastError === null && status.lastAttemptAt !== null) {
    return { sent: true, title: TEST_SENT_TITLE, body: TEST_DELIVERED_BODY };
  }
  const code =
    status.lastError ?? (status.lastAttemptAt === null ? "network_error" : "not_registered");
  return { sent: false, title: UNIFIED_PUSH_TEST_NOT_SENT_TITLE, body: DELIVERY_ERROR[code] };
}

/**
 * Computes the next opted-in server list when toggling one server switch. Turning a server on
 * while master is off enables master for that server alone; turning the last server off empties
 * the selection so master turns off too.
 */
export function nextUnifiedPushEnvironmentIds(params: {
  readonly masterEnabled: boolean;
  readonly currentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}): ReadonlyArray<EnvironmentId> {
  if (params.enabled) {
    return params.masterEnabled
      ? dedupeEnvironmentIds([...params.currentIds, params.environmentId])
      : [params.environmentId];
  }
  return dedupeEnvironmentIds(params.currentIds.filter((id) => id !== params.environmentId));
}

export async function saveUnifiedPushSelection(
  environmentIds: ReadonlyArray<EnvironmentId>,
  deps: {
    readonly saveTargets: (ids: ReadonlyArray<EnvironmentId>) => Promise<boolean>;
    readonly requestSync?: () => Promise<void>;
  },
): Promise<boolean> {
  if (!(await deps.saveTargets(dedupeEnvironmentIds(environmentIds)))) return false;
  await (deps.requestSync ?? requestUnifiedPushSync)();
  return true;
}
