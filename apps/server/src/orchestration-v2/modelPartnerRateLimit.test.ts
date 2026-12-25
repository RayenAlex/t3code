import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import { parseModelPartnerRateLimit } from "./modelPartnerRateLimit.ts";

const NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-25T12:00:00.000Z"));

describe("parseModelPartnerRateLimit", () => {
  it("parses the ZCode/GLM 1308 usage limit message with a local reset time", () => {
    const text = "1308 [1308][已达到 5 小时的使用上限。您的限额将在 2026-12-25 17:24:50 重置。]";
    const expectedMs = DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe("2026-12-25T17:24:50", {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      }),
    );
    const result = parseModelPartnerRateLimit(text, NOW_MS);
    expect(result.isRateLimit).toBe(true);
    expect(result.resetAtMs).toBe(expectedMs);
  });

  it("parses parenthesized Chinese reset time and English reset keywords with ISO-8601 timestamps", () => {
    const expected = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-26T01:30:00.000Z"));
    const fromChinese = parseModelPartnerRateLimit(
      "Error 1308: 已达到使用上限，限额将在 (2026-12-26 09:30:00) 重置",
      NOW_MS,
    );
    const fromChineseParens = parseModelPartnerRateLimit(
      `Error 1308 限额将在(2026-12-25 17:24:50)重置`,
      NOW_MS,
    );
    const expectedParenMs = DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe("2026-12-25T17:24:50", {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      }),
    );
    expect(fromChineseParens).toEqual({ isRateLimit: true, resetAtMs: expectedParenMs });

    const isoSamples = [
      "rate_limit_exceeded: quota resets until 2026-12-26T01:30:00Z, slow down",
      "429 Too Many Requests; retry at 2026-12-26T01:30:00.000Z",
      "429 rate limit reached, reset after 2026-12-26T09:30:00+08:00",
    ];
    for (const sample of isoSamples) {
      const result = parseModelPartnerRateLimit(sample, NOW_MS);
      expect(result.isRateLimit).toBe(true);
      expect(result.resetAtMs).toBe(expected);
    }
    expect(fromChinese.isRateLimit).toBe(true);
    expect(fromChinese.resetAtMs).toBe(
      DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe("2026-12-26T09:30:00", {
          timeZone: DateTime.zoneMakeLocal(),
          adjustForTimeZone: true,
        }),
      ),
    );
  });

  it("only reads ISO timestamps near reset/until/retry keywords and parses retry-after seconds", () => {
    const farIso = "2020-01-01T00:00:00Z";
    const farWindow = `rate limit exceeded happened at ${farIso} long before anything else ${"x".repeat(40)}`;
    expect(parseModelPartnerRateLimit(farWindow, NOW_MS)).toEqual({
      isRateLimit: true,
      resetAtMs: null,
    });

    expect(parseModelPartnerRateLimit("rate_limit_exceeded; retry-after: 30", NOW_MS)).toEqual({
      isRateLimit: true,
      resetAtMs: NOW_MS + 30_000,
    });
    expect(parseModelPartnerRateLimit("Too Many Requests (retry after 45)", NOW_MS)).toEqual({
      isRateLimit: true,
      resetAtMs: NOW_MS + 45_000,
    });
    const eventMs = NOW_MS - 120_000;
    expect(parseModelPartnerRateLimit("rate_limit_exceeded; retry-after: 30", eventMs)).toEqual({
      isRateLimit: true,
      resetAtMs: eventMs + 30_000,
    });
  });

  it("returns null resetAtMs when a rate limit names no reset time", () => {
    for (const text of [
      "rate_limit_error: insufficient quota balance",
      "rate limit exceeded for model glm-5",
      "HTTP 429: rate limit reached, please try again later",
      "Error 1308 已达到并发限额",
    ]) {
      const result = parseModelPartnerRateLimit(text, NOW_MS);
      expect(result.isRateLimit).toBe(true);
      expect(result.resetAtMs).toBeNull();
    }
  });

  it("does not flag ordinary errors, numbers or unrelated uses of limit/rate", () => {
    const counterexamples: ReadonlyArray<string | null | undefined> = [
      "TypeError: limit is not a function",
      "429 lines changed in diff",
      "rate of change failed",
      "SQLITE_ERROR: no such column: rate_limit_flag near line 1429",
      "tsc TS2322: Type 'string' is not assignable to type 'RateLimit'",
      "Request failed with status 502 Bad Gateway",
      "",
      null,
      undefined,
    ];
    for (const text of counterexamples) {
      expect(parseModelPartnerRateLimit(text, NOW_MS)).toEqual({
        isRateLimit: false,
        resetAtMs: null,
      });
    }
  });
});
