import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "@effect/vitest";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";

import {
  DELIVERY_ERROR,
  selectUnifiedPushServer,
  unifiedPushTestOutcome,
} from "./unifiedPushSettingsLogic";

const ENVIRONMENT_B = EnvironmentId.make("environment-b");

const status = (overrides: Partial<UnifiedPushStatus>): UnifiedPushStatus => ({
  registered: true,
  registeredAt: "2026-12-27T00:00:00.000Z",
  lastAttemptAt: "2026-12-27T00:01:00.000Z",
  lastSuccessAt: "2026-12-27T00:01:00.000Z",
  lastError: null,
  lastHttpStatus: 200,
  ...overrides,
});

describe("unifiedPushTestOutcome", () => {
  it("is sent only for a registered device whose last attempt went through", () => {
    expect(unifiedPushTestOutcome(status({}))).toEqual({
      sent: true,
      title: "Test notification sent",
      body: "The push server took it. Check this phone's notifications in a moment.",
    });
  });

  it("is not sent when the push server answered with an error", () => {
    const outcome = unifiedPushTestOutcome(
      status({ lastError: "http_error", lastHttpStatus: 502 }),
    );

    expect(outcome.sent).toBe(false);
    expect(outcome.title).toBe("Test notification not sent");
    expect(outcome.body).toBe(DELIVERY_ERROR.http_error);
  });

  it("is not sent when the registration lapsed", () => {
    const expired = unifiedPushTestOutcome(
      status({ registered: false, registeredAt: null, lastError: "endpoint_expired" }),
    );
    const unknown = unifiedPushTestOutcome(
      status({ registered: false, registeredAt: null, lastSuccessAt: null }),
    );

    expect(expired.body).toBe(DELIVERY_ERROR.endpoint_expired);
    expect(unknown.body).toBe(DELIVERY_ERROR.not_registered);
  });

  it("is not sent when nothing was attempted, whatever an earlier push left behind", () => {
    const outcome = unifiedPushTestOutcome(status({ lastAttemptAt: null, lastSuccessAt: null }));

    expect(outcome.sent).toBe(false);
    expect(outcome.title).toBe("Test notification not sent");
    expect(outcome.body).toBe(DELIVERY_ERROR.network_error);
  });
});

describe("selectUnifiedPushServer", () => {
  it("saves the choice, then only asks the sync to run", async () => {
    const order: string[] = [];
    const requestSync = vi.fn(async () => {
      order.push("sync");
    });

    const selected = await selectUnifiedPushServer(ENVIRONMENT_B, {
      saveTarget: async (environmentId) => {
        order.push(`save:${environmentId}`);
        return true;
      },
      requestSync,
    });

    expect(selected).toBe(true);
    expect(order).toEqual(["save:environment-b", "sync"]);
  });

  it("stops at a choice that could not be saved", async () => {
    const requestSync = vi.fn(() => Promise.resolve());

    const selected = await selectUnifiedPushServer(ENVIRONMENT_B, {
      saveTarget: async () => false,
      requestSync,
    });

    expect(selected).toBe(false);
    expect(requestSync).not.toHaveBeenCalled();
  });
});
