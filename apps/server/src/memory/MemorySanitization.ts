import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

const TEXT_ENCODER = new TextEncoder();

/** ASCII-only lowercase to match SQLite's built-in `lower()` deterministically. */
function foldAsciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

/** Matches SQLite trigger normalization: curly single quotes -> straight apostrophe + ASCII lower. */
export function normalizeSearchText(value: string): string {
  return foldAsciiLower(value.replaceAll("\u2019", "'").replaceAll("\u2018", "'"));
}

export function sanitizeXmlDelimiters(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function sanitizeXmlAttributeValue(value: string): string {
  return sanitizeXmlDelimiters(value).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** Shared canonical workspace-relative path normalization for both anchor writes and search queries. */
export function normalizeMemoryRelativePath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/");
  const hasLeadingSlash = cleaned.startsWith("/");
  const segments = cleaned.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  return hasLeadingSlash ? `/${segments.join("/")}` : segments.join("/");
}

function normalizeMemoryTitle(title: string): string {
  return foldAsciiLower(title.trim().replace(/\s+/g, " "));
}

export function computeFactKey(input: {
  readonly category?: string | undefined;
  readonly title: string;
}): string {
  const payload = `${input.category ?? "USER"}\0${normalizeMemoryTitle(input.title)}`;
  return bytesToHex(sha256(TEXT_ENCODER.encode(payload))).slice(0, 32);
}

export function computeMemoryContentHash(input: {
  readonly category?: string | undefined;
  readonly title: string;
  readonly body: string;
  readonly tags?: ReadonlyArray<string> | undefined;
}): string {
  const normTags = [...(input.tags ?? [])]
    .map((tag) => foldAsciiLower(tag.trim()))
    .filter((tag) => tag.length > 0)
    .toSorted();
  const payload = [
    input.category ?? "USER",
    normalizeMemoryTitle(input.title),
    input.body.trim().replace(/\r\n/g, "\n"),
    normTags.join("\0"),
  ].join("\u001f");
  return bytesToHex(sha256(TEXT_ENCODER.encode(payload))).slice(0, 32);
}

export function computeRequestHash(parts: ReadonlyArray<string>): string {
  return bytesToHex(sha256(TEXT_ENCODER.encode(parts.join("\u001f")))).slice(0, 32);
}

const HIGH_CONFIDENCE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{24,}=*\b/i,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^/\s:@]+:[^/\s@]+@/i,
];

/** Hard redline guard preventing plaintext credentials from persisting into memory entries. */
export function containsHighConfidenceSecret(text: string): boolean {
  if (text.length < 16) return false;
  for (const pattern of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}
