import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const AGY_MONITOR_DEFAULT_PORT = 8787;

export const AGY_MONITOR_PROXY_PREFIX = "/api/agy-monitor/ui" as const;

export function agyMonitorProxyBasePath(port: number): string {
  return `${AGY_MONITOR_PROXY_PREFIX}/${port}`;
}

export const AgyMonitorPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

export const AgyMonitorStatusInput = Schema.Struct({
  port: Schema.optionalKey(AgyMonitorPort),
  standalonePath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AgyMonitorStatusInput = typeof AgyMonitorStatusInput.Type;

export const AgyMonitorStartInput = Schema.Struct({
  port: Schema.optionalKey(AgyMonitorPort),
  standalonePath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AgyMonitorStartInput = typeof AgyMonitorStartInput.Type;

export const AgyMonitorStopInput = Schema.Struct({
  port: Schema.optionalKey(AgyMonitorPort),
});
export type AgyMonitorStopInput = typeof AgyMonitorStopInput.Type;

export const AgyMonitorErrorReason = Schema.Literals([
  "not_found",
  "invalid_path",
  "port_in_use",
  "exit_before_ready",
  "timeout",
  "spawn_failed",
]);
export type AgyMonitorErrorReason = typeof AgyMonitorErrorReason.Type;

export const AgyMonitorStatus = Schema.Struct({
  status: Schema.Literals(["running", "stopped"]),
  managed: Schema.Boolean,
  port: AgyMonitorPort,
  discoveredPath: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int),
  errorReason: Schema.NullOr(AgyMonitorErrorReason),
});
export type AgyMonitorStatus = typeof AgyMonitorStatus.Type;
