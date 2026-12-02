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
});
