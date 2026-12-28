import * as Schema from "effect/Schema";

export const UnifiedPushDeviceId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));

export const UnifiedPushActivitySubscriptionId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}$/),
);

export const UnifiedPushSecret = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const UnifiedPushDeviceInput = Schema.Struct({
  deviceId: UnifiedPushDeviceId,
});

export type UnifiedPushDeviceInput = typeof UnifiedPushDeviceInput.Type;

export const UnifiedPushRegisterInput = Schema.Struct({
  deviceId: UnifiedPushDeviceId,
  endpoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  secret: UnifiedPushSecret,
  /** Optional so pre-Live-Update clients keep sending alerts only; only true opts into the card. */
  liveUpdates: Schema.optionalKey(Schema.Boolean),
  // The phone rotates this when toggling the card. Alerts keep their existing signing secret.
  activitySubscriptionId: Schema.optionalKey(UnifiedPushActivitySubscriptionId),
});

export type UnifiedPushRegisterInput = typeof UnifiedPushRegisterInput.Type;

export const UnifiedPushDeliveryErrorCode = Schema.Literals([
  "invalid_endpoint",
  "endpoint_not_allowed",
  "not_registered",
  "endpoint_expired",
  "unauthorized",
  "rate_limited",
  "timeout",
  "network_error",
  "http_error",
  "storage_error",
  "registration_limit",
]);

export type UnifiedPushDeliveryErrorCode = typeof UnifiedPushDeliveryErrorCode.Type;

export const UnifiedPushStatus = Schema.Struct({
  registered: Schema.Boolean,
  registeredAt: Schema.NullOr(Schema.String),
  lastAttemptAt: Schema.NullOr(Schema.String),
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(UnifiedPushDeliveryErrorCode),
  lastHttpStatus: Schema.NullOr(Schema.Number),
  /** Optional so clients reading older servers decode a status that predates Live Updates. */
  liveUpdates: Schema.optionalKey(Schema.Boolean),
});

export type UnifiedPushStatus = typeof UnifiedPushStatus.Type;

export class UnifiedPushError extends Schema.TaggedError<UnifiedPushError>()("UnifiedPushError", {
  code: UnifiedPushDeliveryErrorCode,
  message: Schema.String,
}) {}
