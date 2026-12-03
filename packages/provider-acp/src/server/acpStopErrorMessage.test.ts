import { describe, expect, it } from "vite-plus/test";

import { acpStopErrorMessage } from "./adapter.ts";

describe("acpStopErrorMessage", () => {
  it("returns undefined when there is no error", () => {
    expect(acpStopErrorMessage(null)).toBeUndefined();
    expect(acpStopErrorMessage(undefined)).toBeUndefined();
  });

  it("prefers a non-blank top-level message", () => {
    expect(acpStopErrorMessage({ code: 1, message: "  top  " })).toBe("  top  ");
  });

  it("prefers a non-blank top-level message over data", () => {
    expect(
      acpStopErrorMessage({
        code: 1,
        message: "top",
        data: { message: "nested" },
      }),
    ).toBe("top");
  });

  it("falls back to string data", () => {
    expect(acpStopErrorMessage({ code: 1, message: "", data: "real reason" })).toBe("real reason");
  });

  it("returns undefined for blank string data", () => {
    expect(acpStopErrorMessage({ code: 1, message: "   ", data: "   " })).toBeUndefined();
  });

  it.each(["message", "detail", "reason", "error"] as const)(
    "probes the %s key of object data",
    (key) => {
      expect(acpStopErrorMessage({ code: 1, message: "", data: { [key]: "x" } })).toBe("x");
    },
  );

  it("probes a nested error object's message", () => {
    expect(
      acpStopErrorMessage({
        code: 1,
        message: "",
        data: { error: { message: "nested" } },
      }),
    ).toBe("nested");
  });

  it("skips blank keys and keeps probing", () => {
    expect(
      acpStopErrorMessage({
        code: 1,
        message: "",
        data: { message: "  ", detail: "later" },
      }),
    ).toBe("later");
  });

  it("returns undefined for non-object data", () => {
    expect(acpStopErrorMessage({ code: 1, message: "", data: 42 })).toBeUndefined();
  });

  it("returns undefined for object data without a known key", () => {
    expect(acpStopErrorMessage({ code: 1, message: "", data: { foo: "bar" } })).toBeUndefined();
  });

  it("preserves a specific message instead of leaking raw stack traces from data", () => {
    expect(
      acpStopErrorMessage({
        code: -32603,
        message: "Rate limit exceeded",
        data: "Error: 429\n    at internalHandler (/app/server.js:42:11)",
      }),
    ).toBe("Rate limit exceeded");
  });

  it.each(["Internal error", "Request failed", "Unknown error", "Server error."] as const)(
    "extracts the real reason from data when message is generic (%s)",
    (message) => {
      expect(
        acpStopErrorMessage({
          code: -32603,
          message,
          data: { detail: "Model quota exhausted" },
        }),
      ).toBe("Model quota exhausted");
      expect(
        acpStopErrorMessage({
          code: -32603,
          message,
          data: "Upstream 503 service unavailable",
        }),
      ).toBe("Upstream 503 service unavailable");
      expect(
        acpStopErrorMessage({
          code: -32603,
          message,
          data: { error: { message: "Auth token expired" } },
        }),
      ).toBe("Auth token expired");
    },
  );

  it("keeps the generic message when data carries no usable reason", () => {
    expect(acpStopErrorMessage({ code: -32603, message: "Internal error" })).toBe("Internal error");
    expect(
      acpStopErrorMessage({ code: -32603, message: "Internal error", data: { foo: "bar" } }),
    ).toBe("Internal error");
  });
});
