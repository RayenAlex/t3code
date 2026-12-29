import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "@effect/vitest";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";

import {
  DELIVERY_ERROR,
  nextUnifiedPushEnvironmentIds,
  saveUnifiedPushSelection,
  unifiedPushTestOutcome,
} from "./unifiedPushSettingsLogic";

const ENVIRONMENT_A = EnvironmentId.make("environment-a");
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
});

describe("nextUnifiedPushEnvironmentIds", () => {
  it("enables only the toggled server when master was off", () => {
    expect(
      nextUnifiedPushEnvironmentIds({
        masterEnabled: false,
        currentIds: [ENVIRONMENT_A],
        environmentId: ENVIRONMENT_B,
        enabled: true,
      }),
    ).toEqual([ENVIRONMENT_B]);
  });

  it("adds and removes individual servers when master is on", () => {
    expect(
      nextUnifiedPushEnvironmentIds({
        masterEnabled: true,
        currentIds: [ENVIRONMENT_A],
        environmentId: ENVIRONMENT_B,
        enabled: true,
      }),
    ).toEqual([ENVIRONMENT_A, ENVIRONMENT_B]);

    expect(
      nextUnifiedPushEnvironmentIds({
        masterEnabled: true,
        currentIds: [ENVIRONMENT_A],
        environmentId: ENVIRONMENT_A,
        enabled: false,
      }),
    ).toEqual([]);
  });
});

describe("saveUnifiedPushSelection", () => {
  it("saves deduplicated targets before requesting sync", async () => {
    const order: string[] = [];
    const requestSync = vi.fn(async () => {
      order.push("sync");
    });

    const saved = await saveUnifiedPushSelection([ENVIRONMENT_B, ENVIRONMENT_B, ENVIRONMENT_A], {
      saveTargets: async (ids) => {
        order.push(`save:${ids.join(",")}`);
        return true;
      },
      requestSync,
    });

    expect(saved).toBe(true);
    expect(order).toEqual(["save:environment-b,environment-a", "sync"]);
  });
});
