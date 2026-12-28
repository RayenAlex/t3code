import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { UnifiedPushDeliveryErrorCode } from "@t3tools/contracts/rpc";
import {
  type AndroidAgentActivityData,
  isAgentActivityTextKey,
  shortenAgentActivityText,
} from "@t3tools/shared/agentAwareness";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";

export const UNIFIED_PUSH_MAX_DEVICES = 32;
export const UNIFIED_PUSH_REQUEST_TIMEOUT = "10 seconds";
// ntfy and most distributors drop larger message bodies.
export const UNIFIED_PUSH_MAX_BODY_BYTES = 4096;
export const UNIFIED_PUSH_USER_AGENT = "T3-Code-UnifiedPush/1";
export const UNIFIED_PUSH_RETRY_DELAY_MS = 2_000;
export const UNIFIED_PUSH_RETRY_AFTER_MAX_MS = 30_000;
export const UNIFIED_PUSH_PROTOCOL = "t3-up-v1";
export const UNIFIED_PUSH_TITLE_MAX_LENGTH = 120;
export const UNIFIED_PUSH_BODY_MAX_LENGTH = 608;
export const UNIFIED_PUSH_ALLOWED_ORIGINS_ENV = "T3_UNIFIED_PUSH_ALLOWED_ORIGINS";

export type UnifiedPushNotifyPhase =
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed";

export type UnifiedPushDeliveryCode = Exclude<
  UnifiedPushDeliveryErrorCode,
  "invalid_endpoint" | "not_registered" | "storage_error" | "registration_limit"
>;

export type UnifiedPushEndpointRejection = "invalid_endpoint" | "endpoint_not_allowed";

export type UnifiedPushEndpointCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: UnifiedPushEndpointRejection };

export type UnifiedPushOutcome =
  | { readonly kind: "delivered"; readonly httpStatus: number }
  | {
      readonly kind: "failed";
      readonly code: UnifiedPushDeliveryCode;
      readonly httpStatus: number | null;
      readonly retryable: boolean;
      readonly retryAfterMs: number | null;
    };

export interface UnifiedPushAlertInput {
  readonly deviceId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly phase: UnifiedPushNotifyPhase;
  readonly occurrenceId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly updatedAtMs: number;
}

export interface UnifiedPushTestInput {
  readonly deviceId: string;
  readonly environmentId: string;
  readonly nonceHex: string;
  readonly updatedAtMs: number;
}

/** The ongoing card, with the same keys as the relay's FCM data push so one native renderer serves both. */
export type UnifiedPushActivityFields = AndroidAgentActivityData & {
  readonly activity_subscription_id?: string;
};

export type UnifiedPushAlertFields = {
  readonly alert_id: string;
  readonly alert_group: string;
  readonly alert_title: string;
  readonly alert_body: string;
  readonly alert_path: string;
};

type UnifiedPushEnvelope = {
  readonly t3_kind: "agent_activity";
  readonly device_id: string;
  readonly environment_id: string;
  readonly updated_at: string;
  readonly test?: "1";
};

export type UnifiedPushAlertMessage = UnifiedPushEnvelope & UnifiedPushAlertFields;

/**
 * An alert, the card, or both; the device requires at least one and ignores what it cannot show.
 * The index stays writable because fitting the budget rewrites fields by name.
 */
export type UnifiedPushMessage = UnifiedPushEnvelope &
  Partial<UnifiedPushAlertFields> &
  Partial<UnifiedPushActivityFields> & { [field: string]: string | undefined };

const utf8 = (value: string) => new TextEncoder().encode(value);

export const isUnifiedPushNotifyPhase = (
  phase: string | undefined,
): phase is UnifiedPushNotifyPhase =>
  phase === "waiting_for_approval" ||
  phase === "waiting_for_input" ||
  phase === "completed" ||
  phase === "failed";

const NOTIFY_TITLES: Record<UnifiedPushNotifyPhase, string> = {
  waiting_for_approval: "需要你的审批",
  waiting_for_input: "等待你的回答",
  completed: "任务已完成",
  failed: "任务执行失败",
};

export const sha256Hex = (value: string) => bytesToHex(sha256(utf8(value)));

export const unifiedPushAlertId = (
  environmentId: string,
  threadId: string,
  phase: UnifiedPushNotifyPhase,
  occurrenceId: string,
) =>
  sha256Hex(JSON.stringify([UNIFIED_PUSH_PROTOCOL, environmentId, threadId, phase, occurrenceId]));

export const unifiedPushAlertGroupId = (environmentId: string, threadId: string) =>
  sha256Hex(JSON.stringify(["t3-up-thread-v1", environmentId, threadId]));

const cleanTitle = (value: string) =>
  value
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const truncateCodePoints = (value: string, maxLength: number) =>
  value.length <= maxLength ? value : [...value].slice(0, maxLength).join("");

export const encodeUnifiedPushPayload = (message: UnifiedPushMessage) =>
  Base64Url.encode(utf8(JSON.stringify(message)));

const encodedBodyBytes = (message: UnifiedPushMessage) =>
  utf8(
    JSON.stringify({
      up: "1",
      payload: encodeUnifiedPushPayload(message),
      signature: "0".repeat(64),
    }),
  ).byteLength;

/**
 * Shortens the longest prose field until the signed body fits the distributor's limit. A row that
 * cannot shrink gives up its place to the rows above it; identifiers are never touched.
 */
const fitBodyLimit = <T extends UnifiedPushMessage>(message: T): T => {
  const fitted: UnifiedPushMessage = { ...message };
  const encoder = new TextEncoder();
  const candidates = Object.keys(fitted).filter(isAgentActivityTextKey);
  while (encodedBodyBytes(fitted) > UNIFIED_PUSH_MAX_BODY_BYTES) {
    const key = candidates
      .filter((candidate) => fitted[candidate] !== undefined)
      .sort((a, b) => encoder.encode(fitted[b]!).length - encoder.encode(fitted[a]!).length)[0];
    if (key !== undefined) {
      const shortened = shortenAgentActivityText(key, fitted[key]!);
      if (shortened !== null) {
        fitted[key] = shortened;
        continue;
      }
      candidates.splice(candidates.indexOf(key), 1);
      continue;
    }
    const lastRow = Object.keys(fitted)
      .filter((candidate) => candidate.startsWith("activity_line_"))
      .sort()
      .pop();
    if (lastRow === undefined) break;
    delete fitted[lastRow];
  }
  return fitted as T;
};

export const buildUnifiedPushAlert = (input: UnifiedPushAlertInput): UnifiedPushAlertMessage =>
  fitBodyLimit({
    t3_kind: "agent_activity",
    device_id: input.deviceId,
    environment_id: input.environmentId,
    alert_id: unifiedPushAlertId(
      input.environmentId,
      input.threadId,
      input.phase,
      input.occurrenceId,
    ),
    alert_group: unifiedPushAlertGroupId(input.environmentId, input.threadId),
    alert_title: truncateCodePoints(NOTIFY_TITLES[input.phase], UNIFIED_PUSH_TITLE_MAX_LENGTH),
    alert_body: truncateCodePoints(
      `${cleanTitle(input.projectTitle)} · ${cleanTitle(input.threadTitle) || "未命名会话"}`,
      UNIFIED_PUSH_BODY_MAX_LENGTH,
    ),
    alert_path: `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`,
    updated_at: String(input.updatedAtMs),
  });

export const buildUnifiedPushTest = (input: UnifiedPushTestInput): UnifiedPushMessage =>
  fitBodyLimit({
    t3_kind: "agent_activity",
    device_id: input.deviceId,
    environment_id: input.environmentId,
    alert_id: sha256Hex(input.nonceHex),
    alert_group: unifiedPushAlertGroupId(input.environmentId, "test"),
    alert_title: "T3 Code 测试通知",
    alert_body: "UnifiedPush 已成功送达",
    alert_path: "/",
    updated_at: String(input.updatedAtMs),
    test: "1",
  });

/**
 * The card on its own: work that starts, changes phase or ends without alerting. The fields of a
 * null aggregate clear it, exactly as the relay's empty FCM card does.
 */
export const buildUnifiedPushActivity = (input: {
  readonly deviceId: string;
  readonly environmentId: string;
  readonly updatedAtMs: number;
  readonly activity: UnifiedPushActivityFields;
}): UnifiedPushMessage =>
  fitBodyLimit({
    t3_kind: "agent_activity",
    device_id: input.deviceId,
    environment_id: input.environmentId,
    updated_at: String(input.updatedAtMs),
    ...input.activity,
  });

/** One push carries an alert and the card it belongs to, so the budget is refit for both. */
export const withUnifiedPushActivity = <T extends UnifiedPushMessage>(
  message: T,
  activity: UnifiedPushActivityFields,
): T => fitBodyLimit({ ...message, ...activity });

export const encodeUnifiedPushBody = (payload: string, signature: string) =>
  utf8(JSON.stringify({ up: "1", payload, signature }));

export const decodeUnifiedPushSecret = (secretHex: string) =>
  Result.getOrElse(Hex.decode(secretHex), () => new Uint8Array());

export const signUnifiedPushPayload = Effect.fn("unifiedPushDelivery.sign")(function* (
  mac: Mac.Mac["Service"],
  secretHex: string,
  payload: string,
) {
  const key = yield* Mac.key(Mac.hmacSha256, decodeUnifiedPushSecret(secretHex));
  return Hex.encode(yield* mac.sign(key, utf8(`${UNIFIED_PUSH_PROTOCOL}.${payload}`)));
}, Effect.orDie);

const blockedIpv4 = (hostname: string) => {
  const [a, b, c, d] = hostname.split(".").map(Number);
  return a === 127 || (a === 0 && b === 0 && c === 0 && d === 0) || (a === 169 && b === 254);
};

const blockedIpv6 = (hostname: string) => {
  const address = hostname.slice(1, -1).toLowerCase();
  if (address === "::" || address === "::1") return true;
  if (/^fe[89ab][0-9a-f]:/.test(address)) return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped === null) return false;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return blockedIpv4(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`);
};

export const isBlockedUnifiedPushHost = (hostname: string) => {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower.startsWith("[")) return blockedIpv6(lower);
  return /^\d+\.\d+\.\d+\.\d+$/.test(lower) && blockedIpv4(lower);
};

const originOf = (entry: string) => {
  try {
    const origin = new URL(entry).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
};

export const parseUnifiedPushAllowedOrigins = (
  value: string | undefined,
): ReadonlyArray<string> | null => {
  if (value === undefined || value.trim() === "") return null;
  const origins = new Set<string>();
  for (const entry of value.split(",")) {
    const trimmed = entry.trim();
    const origin = originOf(trimmed);
    if (trimmed !== "" && origin !== null) origins.add(origin);
  }
  return [...origins];
};

export const validateUnifiedPushEndpoint = (
  endpoint: string,
  allowedOrigins: ReadonlyArray<string> | null,
): UnifiedPushEndpointCheck => {
  if (
    endpoint.length === 0 ||
    endpoint.length > 2048 ||
    /[\u0000-\u0020\u007f-\u009f]/.test(endpoint)
  ) {
    return { ok: false, code: "invalid_endpoint" };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, code: "invalid_endpoint" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, code: "invalid_endpoint" };
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    return { ok: false, code: "invalid_endpoint" };
  }
  if (isBlockedUnifiedPushHost(url.hostname)) {
    return { ok: false, code: "endpoint_not_allowed" };
  }
  if (allowedOrigins !== null && !allowedOrigins.includes(url.origin)) {
    return { ok: false, code: "endpoint_not_allowed" };
  }
  return { ok: true };
};

export const parseUnifiedPushRetryAfterMs = (header: string | undefined) => {
  if (header === undefined || !/^\d+$/.test(header.trim())) return null;
  const seconds = Number(header.trim());
  return Number.isSafeInteger(seconds) ? seconds * 1_000 : null;
};

export const unifiedPushRetryDelayMs = (retryAfterMs: number | null) =>
  Math.min(
    Math.max(retryAfterMs ?? UNIFIED_PUSH_RETRY_DELAY_MS, UNIFIED_PUSH_RETRY_DELAY_MS),
    UNIFIED_PUSH_RETRY_AFTER_MAX_MS,
  );

const failedOutcome = (
  httpStatus: number,
  code: UnifiedPushDeliveryCode,
  retryable = false,
  retryAfterMs: number | null = null,
): UnifiedPushOutcome => ({ kind: "failed", code, httpStatus, retryable, retryAfterMs });

export const classifyUnifiedPushStatus = (
  status: number,
  retryAfterHeader: string | undefined,
): UnifiedPushOutcome => {
  if (status >= 200 && status < 300) return { kind: "delivered", httpStatus: status };
  if (status === 401 || status === 403) return failedOutcome(status, "unauthorized");
  if (status === 404 || status === 410) return failedOutcome(status, "endpoint_expired");
  if (status === 408) return failedOutcome(status, "timeout", true);
  if (status === 429) {
    return failedOutcome(
      status,
      "rate_limited",
      true,
      parseUnifiedPushRetryAfterMs(retryAfterHeader),
    );
  }
  return failedOutcome(status, "http_error", status >= 500);
};

export const UNIFIED_PUSH_NETWORK_FAILURE: UnifiedPushOutcome = {
  kind: "failed",
  code: "network_error",
  httpStatus: null,
  retryable: true,
  retryAfterMs: null,
};

export const UNIFIED_PUSH_TIMEOUT_FAILURE: UnifiedPushOutcome = {
  kind: "failed",
  code: "timeout",
  httpStatus: null,
  retryable: true,
  retryAfterMs: null,
};

export const UNIFIED_PUSH_ENDPOINT_BLOCKED: UnifiedPushOutcome = {
  kind: "failed",
  code: "endpoint_not_allowed",
  httpStatus: null,
  retryable: false,
  retryAfterMs: null,
};

export const UNIFIED_PUSH_HEADERS = {
  "content-type": "application/octet-stream",
  "user-agent": UNIFIED_PUSH_USER_AGENT,
  "x-unifiedpush": "1",
} as const;
