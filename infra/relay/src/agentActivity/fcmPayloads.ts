import { isAgentActivityTextKey, shortenAgentActivityText } from "@t3tools/shared/agentAwareness";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

// The same card fields a host sends over UnifiedPush, so one native renderer serves both transports.
export { androidAgentActivityData as androidActivityData } from "@t3tools/shared/agentAwareness";

/**
 * Lets the device ignore pushes for an account it no longer has without FCM
 * seeing the account id. Builds before 2.4.0 only match the raw `user_id`.
 */
export function androidRecipientData(userId: string, deviceId: string, appVersion: string | null) {
  const readsHash =
    appVersion !== null &&
    parseSemver(appVersion) !== null &&
    compareSemverVersions(appVersion, "2.4.0") >= 0;
  return {
    device_id: deviceId,
    user_hash: hashTelemetryId(`${userId}:${deviceId}`),
    ...(readsHash ? {} : { user_id: userId }),
  };
}

/** Keep Unicode, escaping and grouped alerts within FCM's 4 KB data budget. */
export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(isAgentActivityTextKey);
  while (encoder.encode(JSON.stringify(data)).length > 3800) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const shortened = shortenAgentActivityText(key, data[key]!);
    if (shortened === null) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    data[key] = shortened;
  }
  return data;
}
