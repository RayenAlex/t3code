import { normalizeMemoryRelativePath, normalizeSearchText } from "./MemorySanitization.ts";

const MEMORY_SEARCH_MAX_TOKENS = 8;
const MEMORY_SEARCH_SNIPPET_MAX_CHARS = 240;

export interface ParsedMemorySearchTerms {
  readonly allTerms: ReadonlyArray<string>;
  readonly longTerms: ReadonlyArray<string>;
  readonly ftsMatch: string | null;
}

export type ParseSearchTermsResult =
  | { readonly ok: true; readonly parsed: ParsedMemorySearchTerms }
  | { readonly ok: false; readonly reason: string };

export function parseSearchTerms(query?: string): ParseSearchTermsResult {
  if (query === undefined) {
    return {
      ok: true,
      parsed: { allTerms: [], longTerms: [], ftsMatch: null },
    };
  }
  if (query.includes("\0")) {
    return { ok: false, reason: "Search query must not contain NUL characters." };
  }
  const normalized = normalizeSearchText(query).trim();
  if (normalized.length === 0) {
    return {
      ok: true,
      parsed: { allTerms: [], longTerms: [], ftsMatch: null },
    };
  }
  const rawTokens = normalized.split(/\s+/u).filter((token) => token.length > 0);
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    uniqueTokens.push(token);
  }
  if (uniqueTokens.length > MEMORY_SEARCH_MAX_TOKENS) {
    return {
      ok: false,
      reason: `Search query exceeds maximum of ${MEMORY_SEARCH_MAX_TOKENS} unique terms.`,
    };
  }
  const longTerms = uniqueTokens.filter((token) => [...token].length >= 3);
  const ftsMatch = buildTrigramMatch(longTerms);
  return {
    ok: true,
    parsed: {
      allTerms: uniqueTokens,
      longTerms,
      ftsMatch,
    },
  };
}

function buildTrigramMatch(longTerms: ReadonlyArray<string>): string | null {
  if (longTerms.length === 0) return null;
  return longTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
}

export interface NormalizedPathPrefix {
  readonly prefix: string;
  readonly isDirectoryPrefix: boolean;
}

export type NormalizePathPrefixResult =
  | { readonly ok: true; readonly value: NormalizedPathPrefix | null }
  | { readonly ok: false; readonly reason: string };

export function normalizePathPrefix(raw?: string): NormalizePathPrefixResult {
  if (raw === undefined) {
    return { ok: true, value: null };
  }
  if (raw.includes("\0") || /[\r\n]/.test(raw)) {
    return { ok: false, reason: "Path prefix must not contain control characters." };
  }
  const trimmedSlashes = raw.trim().replaceAll("\\", "/");
  const isDirectoryPrefix = trimmedSlashes.endsWith("/");
  const cleaned = normalizeMemoryRelativePath(raw);
  if (cleaned.length === 0) {
    return { ok: true, value: null };
  }
  if (cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) {
    return { ok: false, reason: "Path prefix must be workspace-relative." };
  }
  const segments = cleaned.split("/");
  if (segments.some((segment) => segment === "..")) {
    return { ok: false, reason: "Path prefix must not contain '..' segments." };
  }
  if (cleaned === "/") {
    return { ok: true, value: null };
  }
  return {
    ok: true,
    value: {
      prefix: cleaned,
      isDirectoryPrefix,
    },
  };
}

export function matchesNormalizedPathPrefix(
  filePath: string,
  parsed: NormalizedPathPrefix,
): boolean {
  const normalized = normalizeMemoryRelativePath(filePath);
  if (parsed.isDirectoryPrefix) {
    return normalized.startsWith(`${parsed.prefix}/`);
  }
  return normalized === parsed.prefix || normalized.startsWith(`${parsed.prefix}/`);
}

export function buildSearchSnippet(
  body: string,
  maxChars: number = MEMORY_SEARCH_SNIPPET_MAX_CHARS,
): string {
  const singleLine = body.trim().replace(/\s+/g, " ");
  const chars = [...singleLine];
  if (chars.length <= maxChars) return singleLine;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}
