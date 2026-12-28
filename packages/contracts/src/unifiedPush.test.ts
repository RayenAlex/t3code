import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";
import {
  UnifiedPushDeviceInput,
  UnifiedPushRegisterInput,
  UnifiedPushStatus,
} from "./unifiedPush.ts";

const decodeDevice = Schema.decodeSync(UnifiedPushDeviceInput);
const decodeRegister = Schema.decodeSync(UnifiedPushRegisterInput);
const decodeUnknownRegister = Schema.decodeUnknownSync(UnifiedPushRegisterInput);
const decodeStatus = Schema.decodeSync(UnifiedPushStatus);
const encodeStatus = Schema.encodeSync(UnifiedPushStatus);

const validDevice = { deviceId: "0123456789abcdef0123456789abcdef" };
const validRegister = {
  ...validDevice,
  endpoint: "https://ntfy.example.test/up/abc?token=xyz",
  secret: "a".repeat(64),
};

describe("UnifiedPush contracts", () => {
  it("accepts well-formed register and device inputs", () => {
    expect(decodeRegister(validRegister)).toEqual(validRegister);
    expect(decodeRegister({ ...validRegister, liveUpdates: true })).toEqual({
      ...validRegister,
      liveUpdates: true,
    });
    expect(() => decodeUnknownRegister({ ...validRegister, liveUpdates: "yes" })).toThrow();
    expect(decodeDevice(validDevice)).toEqual(validDevice);
  });

  it("rejects malformed device ids and secrets", () => {
    expect(() =>
      decodeDevice({
        deviceId: "ABCDEF0123456789ABCDEF0123456789",
      }),
    ).toThrow();
    expect(() => decodeDevice({ deviceId: "short" })).toThrow();
    expect(() =>
      decodeRegister({
        ...validRegister,
        secret: "b".repeat(63),
      }),
    ).toThrow();
  });

  it("rejects oversized or empty endpoints", () => {
    expect(() => decodeRegister({ ...validRegister, endpoint: "" })).toThrow();
    expect(() =>
      decodeRegister({
        ...validRegister,
        endpoint: "https://example.test/" + "x".repeat(2048),
      }),
    ).toThrow();
  });

  it("exposes status without secrets or endpoints", () => {
    const encoded = encodeStatus({
      registered: true,
      registeredAt: "2026-12-27T00:00:00.000Z",
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastHttpStatus: null,
    });
    expect(encoded).not.toHaveProperty("secret");
    expect(encoded).not.toHaveProperty("endpoint");
    expect(decodeStatus(encoded).liveUpdates).toBeUndefined();
  });

  it("registers all four RPC methods as guarded settings writes", () => {
    const methods = [
      WS_METHODS.unifiedPushRegister,
      WS_METHODS.unifiedPushUnregister,
      WS_METHODS.unifiedPushStatus,
      WS_METHODS.unifiedPushTest,
    ];
    expect(new Set(methods).size).toBe(4);
    for (const method of methods) {
      expect(CLIENT_GUARDED_RPC_SCOPES).toHaveProperty(method, "settings:write");
    }
  });
});
