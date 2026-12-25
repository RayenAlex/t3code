import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface ModelPartnerRateLimitInfo {
  readonly isRateLimit: boolean;
  readonly resetAtMs: number | null;
}

const CHINESE_RESET_PATTERN =
  /限额将在\s*[（(]?\s*(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/;
const RESET_KEYWORD_PATTERN = /重置|reset|until|retry/gi;
const ISO_WITH_ZONE_PATTERN =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/i;
const RETRY_AFTER_PATTERN = /retry[- ]after\s*[:=]?\s*(\d+)/i;
const STATUS_429_PATTERN = /(?<![\d.])429(?!\d)/;

const pad2 = (value: string): string => value.padStart(2, "0");

const localDateTimeEpoch = (match: RegExpMatchArray): number | null => {
  const [, year, month, day, hour, minute, second = "00"] = match;
  if (year === undefined || month === undefined || day === undefined) return null;
  if (hour === undefined || minute === undefined) return null;
  const isoLocal = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
  const zoned = DateTime.makeZoned(isoLocal, {
    timeZone: DateTime.zoneMakeLocal(),
    adjustForTimeZone: true,
  });
  return Option.getOrNull(Option.map(zoned, DateTime.toEpochMillis));
};

const isoAfterKeywordEpoch = (text: string): number | null => {
  for (const keyword of text.matchAll(RESET_KEYWORD_PATTERN)) {
    if (keyword.index === undefined) continue;
    const start = keyword.index + keyword[0].length;
    const window = text.slice(start, start + 40);
    const iso = ISO_WITH_ZONE_PATTERN.exec(window)?.[0];
    if (iso === undefined) continue;
    const epoch = Option.getOrNull(Option.map(DateTime.make(iso), DateTime.toEpochMillis));
    if (epoch !== null) return epoch;
  }
  return null;
};

function isRateLimitText(text: string): boolean {
  const lower = text.toLowerCase();
  if (text.includes("1308") && (text.includes("使用上限") || text.includes("限额"))) return true;
  if (text.includes("已达到") && text.includes("使用上限")) return true;
  if (
    lower.includes("rate_limit_error") ||
    lower.includes("rate_limit_exceeded") ||
    lower.includes("rate limit exceeded") ||
    /\btoo many requests\b/i.test(text)
  ) {
    return true;
  }
  return text
    .split(/[\r\n。!！?？;；]+/)
    .some(
      (segment) => STATUS_429_PATTERN.test(segment) && /\b(rate|limits?|quotas?)\b/i.test(segment),
    );
}

/** `referenceMs` is the failure event's timestamp so relative retry-after deadlines never drift. */
export function parseModelPartnerRateLimit(
  text: string | null | undefined,
  referenceMs: number,
): ModelPartnerRateLimitInfo {
  if (text == null || text.length === 0) return { isRateLimit: false, resetAtMs: null };
  if (!isRateLimitText(text)) return { isRateLimit: false, resetAtMs: null };

  const chinese = CHINESE_RESET_PATTERN.exec(text);
  const chineseMs = chinese === null ? null : localDateTimeEpoch(chinese);
  if (chineseMs !== null) return { isRateLimit: true, resetAtMs: chineseMs };

  const isoMs = isoAfterKeywordEpoch(text);
  if (isoMs !== null) return { isRateLimit: true, resetAtMs: isoMs };

  const retryAfter = RETRY_AFTER_PATTERN.exec(text)?.[1];
  if (retryAfter !== undefined) {
    return { isRateLimit: true, resetAtMs: referenceMs + Number(retryAfter) * 1000 };
  }
  return { isRateLimit: true, resetAtMs: null };
}
