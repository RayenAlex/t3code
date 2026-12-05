import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import ts from "typescript-legacy";

export type CheckMode = "staged" | "worktree" | "commit";

export type SuppressionScope = "file-or-range" | "next-line" | "same-line";

export interface SuppressionOccurrence {
  readonly path: string;
  readonly directive: string;
  readonly rule: string;
  readonly scope: SuppressionScope;
  readonly statementFingerprint: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly raw: string;
}

export interface SuppressionBaselineEntry {
  readonly path: string;
  readonly directive: string;
  readonly rule: string;
  readonly statementFingerprint: string;
  readonly count: number;
}

export interface ForkCommentOccurrence {
  readonly path: string;
  readonly fingerprint: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly raw: string;
}

export interface ForkCommentBaselineEntry {
  readonly path: string;
  readonly fingerprint: string;
  readonly count: number;
}

export interface ForkHygieneBaseline {
  readonly version: 1;
  readonly suppressions: ReadonlyArray<SuppressionBaselineEntry>;
  readonly forkComments: ReadonlyArray<ForkCommentBaselineEntry>;
}

export type ViolationKind =
  | "missing-base-ref"
  | "baseline-expanded"
  | "a1-blanket-disable"
  | "a1-file-or-range-disable"
  | "a1-ts-directive"
  | "a1-new-suppression"
  | "fork-explanatory-comment";

export interface HygieneViolation {
  readonly kind: ViolationKind;
  readonly path: string;
  readonly line?: number;
  readonly detail: string;
}

export interface HygieneCheckResult {
  readonly ok: boolean;
  readonly baseRef: string;
  readonly mergeBase: string | null;
  readonly checkedFiles: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<HygieneViolation>;
  readonly observedBaseline: ForkHygieneBaseline;
}

export interface ChangedFileDiff {
  readonly path: string;
  readonly oldPath: string | null;
  readonly addedLines: ReadonlySet<number>;
  readonly isDeleted: boolean;
}

export const DEFAULT_BASELINE_PATH = "scripts/fork-hygiene-baseline.json";
export const DEFAULT_BASE_REF = "origin/main";

export const FORK_OWNED_PATH_PREFIXES: ReadonlyArray<string> = [
  "apps/web/src/custom-dock/",
  "apps/web/src/safe-xlsx/",
  "apps/web/src/routes/_chat.settings.safe-data.tsx",
  "apps/web/src/components/settings/AntigravityRelaySettingsSection.tsx",
  "apps/web/src/components/settings/MagpieGlmQuotaSettings",
  "apps/server/src/safeData/",
  "apps/server/src/usage/AgyMonitor",
  "apps/server/src/usage/MagpieGlmQuota",
  "apps/server/src/provider/antigravityExternal/",
  "apps/server/src/provider/antigravityCredentials.ts",
  "apps/server/src/provider/antigravityKeyring.ts",
  "apps/server/src/provider/sessionCorruptionRecovery.ts",
  "apps/server/src/provider/acp/AntigravityLiveStepTelemetry",
  "apps/server/src/provider/acp/AntigravityProtobuf.ts",
  "apps/server/src/git/GitCommitPanel",
  "apps/server/src/git/gitPanel",
  "packages/provider-zcode/",
  "packages/contracts/src/agyMonitor.ts",
  "packages/contracts/src/gitCommitPanel.ts",
  "packages/contracts/src/magpieGlmQuota.ts",
  "packages/contracts/src/safeData",
  "packages/provider-core/src/server/prototypeInstructions",
  "scripts/fork-release-windows.sh",
  "scripts/check-fork-hygiene",
  "scripts/fork-hygiene",
];

const JS_TS_EXT_PATTERN = /\.(?:[cm]?[jt]sx?)$/u;
const SHELL_EXT_PATTERN = /\.sh$/u;
const TYPE_NEGATIVE_TEST_PATTERN = /\.(?:typecheck\.test|test-d)\.[cm]?tsx?$/u;
const PROTOCOL_DIRECTIVE_PATTERN =
  /^(?:\/\s*<reference\b|@vite-ignore\b|v8\s+ignore\b|@jsxImportSource\b|@vitest-environment\b|@preserve\b)/iu;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Short(text: string): string {
  const input = new TextEncoder().encode(text);
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("")
    .slice(0, 12);
}

interface ParsedComment {
  readonly pos: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number;
  readonly raw: string;
  readonly innerText: string;
  readonly isBlock: boolean;
}

export function isForkOwnedPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return FORK_OWNED_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isJsTsPath(filePath: string): boolean {
  return JS_TS_EXT_PATTERN.test(filePath);
}

export function isShellPath(filePath: string): boolean {
  return SHELL_EXT_PATTERN.test(filePath);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function stripCommentDelimiters(raw: string, isBlock: boolean): string {
  if (!isBlock) return raw.slice(2).trim();
  const body = raw.slice(2, raw.endsWith("*/") ? -2 : undefined);
  return body
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*\*\s?/u, "").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim();
}

export function extractJsTsComments(
  filePath: string,
  content: string,
): ReadonlyArray<ParsedComment> {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForPath(filePath),
  );
  const seen = new Map<string, ts.CommentRange>();
  const jsxTextSpans: Array<{ readonly start: number; readonly end: number }> = [];

  const recordRanges = (ranges: ReadonlyArray<ts.CommentRange> | undefined) => {
    if (!ranges) return;
    for (const range of ranges) {
      const key = `${range.pos}:${range.end}`;
      if (!seen.has(key)) seen.set(key, range);
    }
  };

  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxTextSpans.push({ start: node.pos, end: node.end });
      return;
    }
    recordRanges(ts.getLeadingCommentRanges(content, node.pos));
    recordRanges(ts.getTrailingCommentRanges(content, node.end));
    if (ts.isJsxExpression(node) && node.expression === undefined) {
      const openEnd = node.getStart(sourceFile) + 1;
      recordRanges(ts.getLeadingCommentRanges(content, openEnd));
    }
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  };

  visit(sourceFile);

  const results: Array<ParsedComment> = [];
  for (const range of seen.values()) {
    if (jsxTextSpans.some((span) => range.pos >= span.start && range.pos < span.end)) {
      continue;
    }
    const raw = content.slice(range.pos, range.end);
    const startPos = sourceFile.getLineAndCharacterOfPosition(range.pos);
    const endPos = sourceFile.getLineAndCharacterOfPosition(Math.max(range.pos, range.end - 1));
    const isBlock = range.kind === ts.SyntaxKind.MultiLineCommentTrivia;
    results.push({
      pos: range.pos,
      end: range.end,
      startLine: startPos.line + 1,
      endLine: endPos.line + 1,
      startColumn: startPos.character,
      raw,
      innerText: stripCommentDelimiters(raw, isBlock),
      isBlock,
    });
  }
  results.sort((left, right) => left.pos - right.pos);
  return results;
}

function isPureCommentLine(
  lineNumber: number,
  lines: ReadonlyArray<string>,
  comments: ReadonlyArray<ParsedComment>,
): boolean {
  const text = lines[lineNumber - 1] ?? "";
  if (text.trim().length === 0) return true;
  const covering = comments.filter(
    (comment) => comment.startLine <= lineNumber && comment.endLine >= lineNumber,
  );
  if (covering.length === 0) return false;
  let remaining = text;
  for (const comment of covering) {
    if (comment.startLine < lineNumber && comment.endLine > lineNumber) return true;
    const rawLines = comment.raw.split(/\r?\n/u);
    const slice = rawLines[lineNumber - comment.startLine] ?? "";
    remaining = remaining.replace(slice, "");
  }
  return remaining.trim().length === 0;
}

function computeStatementFingerprint(
  lines: ReadonlyArray<string>,
  comments: ReadonlyArray<ParsedComment>,
  comment: ParsedComment,
  scope: SuppressionScope,
): string {
  if (scope === "same-line") {
    const lineText = lines[comment.startLine - 1] ?? "";
    const codeBefore = normalizeWhitespace(lineText.slice(0, comment.startColumn));
    return sha256Short(`same:${codeBefore || "<empty>"}`);
  }
  let targetCode = "<eof>";
  for (let lineNumber = comment.endLine + 1; lineNumber <= lines.length; lineNumber++) {
    if (isPureCommentLine(lineNumber, lines, comments)) continue;
    targetCode = normalizeWhitespace(lines[lineNumber - 1] ?? "");
    break;
  }
  const prefix = scope === "file-or-range" ? "range" : "next";
  return sha256Short(`${prefix}:${targetCode}`);
}

export function parseSuppressionsFromComment(
  filePath: string,
  comment: ParsedComment,
  lines: ReadonlyArray<string>,
  allComments: ReadonlyArray<ParsedComment>,
): ReadonlyArray<SuppressionOccurrence> {
  const text = comment.innerText;
  if (text.length === 0) return [];

  const oxlintMatch = /^(oxlint|eslint)-disable(?:-(next-line|line))?(?=$|\s|--)(.*)$/su.exec(text);
  if (oxlintMatch !== null) {
    const tool = oxlintMatch[1]!;
    const suffix = oxlintMatch[2];
    const directive = suffix ? `${tool}-disable-${suffix}` : `${tool}-disable`;
    const scope: SuppressionScope =
      suffix === "next-line" ? "next-line" : suffix === "line" ? "same-line" : "file-or-range";
    const rest = oxlintMatch[3] ?? "";
    const beforeReason = rest.split(/\s--(?:\s|$)/u)[0] ?? "";
    const rules = beforeReason
      .trim()
      .split(/[\s,]+/u)
      .map((rule) => rule.trim())
      .filter((rule) => rule.length > 0 && rule !== "--");
    const effectiveRules = rules.length > 0 ? rules : ["*"];
    const statementFingerprint = computeStatementFingerprint(lines, allComments, comment, scope);
    return effectiveRules.map((rule) => ({
      path: filePath,
      directive,
      rule,
      scope,
      statementFingerprint,
      startLine: comment.startLine,
      endLine: comment.endLine,
      raw: comment.raw,
    }));
  }

  const effectMatch = /^@effect-diagnostics(?:-(next-line))?(?=$|\s|--|-)(.*)$/su.exec(text);
  if (effectMatch !== null) {
    const suffix = effectMatch[1];
    const directive = suffix ? "@effect-diagnostics-next-line" : "@effect-diagnostics";
    const scope: SuppressionScope = suffix ? "next-line" : "file-or-range";
    const rest = effectMatch[2] ?? "";
    const beforeReason = rest.split(/\s--(?:\s|$)|\s-(?:\s|$)/u)[0] ?? "";
    const tokens = beforeReason
      .trim()
      .split(/[\s,]+/u)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    const rules: Array<string> = [];
    for (const token of tokens) {
      if (!/^(?:\*|[A-Za-z0-9_.-]+)(?::(?:off|warning|error|message|skip-file))?$/u.test(token)) {
        break;
      }
      rules.push(token);
    }
    const effectiveRules = rules.length > 0 ? rules : ["*"];
    const statementFingerprint = computeStatementFingerprint(lines, allComments, comment, scope);
    return effectiveRules.map((rule) => ({
      path: filePath,
      directive,
      rule,
      scope,
      statementFingerprint,
      startLine: comment.startLine,
      endLine: comment.endLine,
      raw: comment.raw,
    }));
  }

  const tsMatch = /^@ts-(ignore|nocheck|expect-error)(?![\w-])(.*)$/su.exec(text);
  if (tsMatch !== null) {
    const kind = tsMatch[1]!;
    const directive = `@ts-${kind}`;
    const scope: SuppressionScope = kind === "nocheck" ? "file-or-range" : "next-line";
    const statementFingerprint = computeStatementFingerprint(lines, allComments, comment, scope);
    return [
      {
        path: filePath,
        directive,
        rule: "*",
        scope,
        statementFingerprint,
        startLine: comment.startLine,
        endLine: comment.endLine,
        raw: comment.raw,
      },
    ];
  }

  return [];
}

function isSuppressionOrControlComment(text: string): boolean {
  if (/^(?:oxlint|eslint)-(?:disable|enable)(?:-(?:next-line|line))?(?=$|\s|--)/u.test(text)) {
    return true;
  }
  if (/^@effect-diagnostics(?:-(?:next-line))?(?=$|\s|--|-)/u.test(text)) {
    return true;
  }
  if (/^@ts-(?:ignore|nocheck|expect-error)(?![\w-])/u.test(text)) {
    return true;
  }
  return PROTOCOL_DIRECTIVE_PATTERN.test(text);
}

export function extractFileSuppressions(
  filePath: string,
  content: string,
): ReadonlyArray<SuppressionOccurrence> {
  if (!isJsTsPath(filePath)) return [];
  const comments = extractJsTsComments(filePath, content);
  const lines = content.split(/\r?\n/u);
  const result: Array<SuppressionOccurrence> = [];
  for (const comment of comments) {
    result.push(...parseSuppressionsFromComment(filePath, comment, lines, comments));
  }
  return result;
}

export function extractForkCommentsInAddedLines(
  filePath: string,
  content: string,
  addedLines: ReadonlySet<number>,
): ReadonlyArray<ForkCommentOccurrence> {
  if (!isForkOwnedPath(filePath) || addedLines.size === 0) return [];
  if (isJsTsPath(filePath)) {
    const comments = extractJsTsComments(filePath, content);
    const lines = content.split(/\r?\n/u);
    const occurrences: Array<ForkCommentOccurrence> = [];
    for (const comment of comments) {
      if (comment.startLine === 1 && comment.raw.startsWith("#!")) continue;
      if (isSuppressionOrControlComment(comment.innerText)) continue;
      let intersects = false;
      for (let line = comment.startLine; line <= comment.endLine; line++) {
        if (addedLines.has(line)) {
          intersects = true;
          break;
        }
      }
      if (!intersects) continue;
      const statementFingerprint = computeStatementFingerprint(
        lines,
        comments,
        comment,
        "next-line",
      );
      const fingerprint = sha256Short(
        `${normalizeWhitespace(comment.innerText)}\0${statementFingerprint}`,
      );
      occurrences.push({
        path: filePath,
        fingerprint,
        startLine: comment.startLine,
        endLine: comment.endLine,
        raw: comment.raw,
      });
    }
    return occurrences;
  }

  if (isShellPath(filePath)) {
    const lines = content.split(/\r?\n/u);
    const occurrences: Array<ForkCommentOccurrence> = [];
    let heredocDelimiter: string | null = null;
    for (let index = 0; index < lines.length; index++) {
      const lineNumber = index + 1;
      const line = lines[index] ?? "";
      if (heredocDelimiter !== null) {
        if (line.trim() === heredocDelimiter) heredocDelimiter = null;
        continue;
      }
      const heredocMatch = /<<-?\s*['"]?([A-Za-z0-9_]+)['"]?/u.exec(line);
      if (heredocMatch !== null && !/^\s*#/u.test(line)) {
        heredocDelimiter = heredocMatch[1]!;
      }
      if (lineNumber === 1 && line.startsWith("#!")) continue;
      if (!/^\s*#/u.test(line)) continue;
      if (!addedLines.has(lineNumber)) continue;
      const trimmed = line.replace(/^\s*#/u, "").trim();
      if (/^shellcheck\s+/u.test(trimmed)) continue;
      const nextCode =
        lines
          .slice(index + 1)
          .find((candidate) => candidate.trim().length > 0 && !/^\s*#/u.test(candidate)) ?? "<eof>";
      const fingerprint = sha256Short(
        `${normalizeWhitespace(trimmed)}\0${sha256Short(normalizeWhitespace(nextCode))}`,
      );
      occurrences.push({
        path: filePath,
        fingerprint,
        startLine: lineNumber,
        endLine: lineNumber,
        raw: line.trim(),
      });
    }
    return occurrences;
  }

  return [];
}

export function suppressionKey(entry: {
  readonly path: string;
  readonly directive: string;
  readonly rule: string;
  readonly statementFingerprint: string;
}): string {
  return `${entry.path}\0${entry.directive}\0${entry.rule}\0${entry.statementFingerprint}`;
}

export function forkCommentKey(entry: {
  readonly path: string;
  readonly fingerprint: string;
}): string {
  return `${entry.path}\0${entry.fingerprint}`;
}

function emptyBaseline(): ForkHygieneBaseline {
  return { version: 1, suppressions: [], forkComments: [] };
}

export function parseBaselineJson(raw: string): ForkHygieneBaseline {
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Invalid fork-hygiene baseline JSON.");
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !Array.isArray(record.suppressions) ||
    !Array.isArray(record.forkComments)
  ) {
    throw new Error("Invalid fork-hygiene baseline schema (expected version 1).");
  }
  const suppressions: Array<SuppressionBaselineEntry> = record.suppressions.map((item) => {
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.path !== "string" ||
      typeof entry.directive !== "string" ||
      typeof entry.rule !== "string" ||
      typeof entry.statementFingerprint !== "string" ||
      typeof entry.count !== "number" ||
      !Number.isInteger(entry.count) ||
      entry.count < 1
    ) {
      throw new Error("Invalid suppression entry in fork-hygiene baseline.");
    }
    return {
      path: entry.path,
      directive: entry.directive,
      rule: entry.rule,
      statementFingerprint: entry.statementFingerprint,
      count: entry.count,
    };
  });
  const forkComments: Array<ForkCommentBaselineEntry> = record.forkComments.map((item) => {
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.path !== "string" ||
      typeof entry.fingerprint !== "string" ||
      typeof entry.count !== "number" ||
      !Number.isInteger(entry.count) ||
      entry.count < 1
    ) {
      throw new Error("Invalid forkComment entry in fork-hygiene baseline.");
    }
    return {
      path: entry.path,
      fingerprint: entry.fingerprint,
      count: entry.count,
    };
  });
  return { version: 1, suppressions, forkComments };
}

function countMap<T>(items: ReadonlyArray<T>, keyFn: (item: T) => string): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = keyFn(item);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function baselineSuppressionMap(baseline: ForkHygieneBaseline): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of baseline.suppressions) {
    const key = suppressionKey(entry);
    map.set(key, (map.get(key) ?? 0) + entry.count);
  }
  return map;
}

function baselineCommentMap(baseline: ForkHygieneBaseline): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of baseline.forkComments) {
    const key = forkCommentKey(entry);
    map.set(key, (map.get(key) ?? 0) + entry.count);
  }
  return map;
}

export function verifyBaselineNotExpanded(
  candidate: ForkHygieneBaseline,
  trusted: ForkHygieneBaseline,
  baselinePath: string,
): ReadonlyArray<HygieneViolation> {
  const violations: Array<HygieneViolation> = [];
  const trustedSupp = baselineSuppressionMap(trusted);
  const candidateSupp = baselineSuppressionMap(candidate);
  for (const [key, count] of candidateSupp) {
    const allowed = trustedSupp.get(key) ?? 0;
    if (count > allowed) {
      const [filePath, directive, rule, fingerprint] = key.split("\0");
      violations.push({
        kind: "baseline-expanded",
        path: baselinePath,
        detail: `Baseline expanded for suppression ${filePath} (${directive} ${rule} #${fingerprint}): ${allowed} -> ${count}`,
      });
    }
  }
  const trustedComments = baselineCommentMap(trusted);
  const candidateComments = baselineCommentMap(candidate);
  for (const [key, count] of candidateComments) {
    const allowed = trustedComments.get(key) ?? 0;
    if (count > allowed) {
      const [filePath, fingerprint] = key.split("\0");
      violations.push({
        kind: "baseline-expanded",
        path: baselinePath,
        detail: `Baseline expanded for fork comment ${filePath} (#${fingerprint}): ${allowed} -> ${count}`,
      });
    }
  }
  return violations;
}

function effectiveBaseline(
  candidate: ForkHygieneBaseline,
  trusted: ForkHygieneBaseline | null,
): ForkHygieneBaseline {
  if (trusted === null) return candidate;
  const trustedSupp = baselineSuppressionMap(trusted);
  const suppressions: Array<SuppressionBaselineEntry> = [];
  for (const entry of candidate.suppressions) {
    const cap = trustedSupp.get(suppressionKey(entry)) ?? 0;
    const count = Math.min(entry.count, cap);
    if (count > 0) suppressions.push({ ...entry, count });
  }
  const trustedComments = baselineCommentMap(trusted);
  const forkComments: Array<ForkCommentBaselineEntry> = [];
  for (const entry of candidate.forkComments) {
    const cap = trustedComments.get(forkCommentKey(entry)) ?? 0;
    const count = Math.min(entry.count, cap);
    if (count > 0) forkComments.push({ ...entry, count });
  }
  return { version: 1, suppressions, forkComments };
}

export const runGit = Effect.fn("forkHygiene.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { status: exitCode, stdout, stderr };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ status: 1, stdout: "", stderr: String(error) })));
});

const readGitBlob = Effect.fn("forkHygiene.readGitBlob")(function* (cwd: string, spec: string) {
  const result = yield* runGit(cwd, ["cat-file", "-p", spec]);
  return result.status === 0 ? result.stdout : null;
});

export function parseUnifiedZeroDiff(diffOutput: string): ReadonlyArray<ChangedFileDiff> {
  const files: Array<ChangedFileDiff> = [];
  let currentPath: string | null = null;
  let currentOldPath: string | null = null;
  let currentAdded = new Set<number>();
  let currentDeleted = false;

  const flush = () => {
    if (currentPath !== null) {
      files.push({
        path: currentPath,
        oldPath: currentOldPath,
        addedLines: currentAdded,
        isDeleted: currentDeleted,
      });
    }
    currentPath = null;
    currentOldPath = null;
    currentAdded = new Set<number>();
    currentDeleted = false;
  };

  for (const line of diffOutput.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
      if (match !== null) {
        currentOldPath = match[1]!;
        currentPath = match[2]!;
      }
      continue;
    }
    if (line.startsWith("rename from ")) {
      currentOldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      currentPath = line.slice("rename to ".length);
      continue;
    }
    if (line === "--- /dev/null") {
      currentOldPath = null;
      continue;
    }
    if (line === "+++ /dev/null") {
      currentDeleted = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (hunk !== null) {
        const start = Number(hunk[1]);
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        for (let offset = 0; offset < count; offset++) {
          currentAdded.add(start + offset);
        }
      }
    }
  }
  flush();
  return files;
}

function classifySuppressionViolationKind(suppression: SuppressionOccurrence): ViolationKind {
  if (
    suppression.directive === "@ts-ignore" ||
    suppression.directive === "@ts-nocheck" ||
    (suppression.directive === "@ts-expect-error" &&
      !TYPE_NEGATIVE_TEST_PATTERN.test(suppression.path))
  ) {
    return "a1-ts-directive";
  }
  if (suppression.rule === "*") {
    return "a1-blanket-disable";
  }
  if (suppression.scope === "file-or-range") {
    return "a1-file-or-range-disable";
  }
  return "a1-new-suppression";
}

function buildObservedBaseline(
  netSuppressions: ReadonlyArray<SuppressionOccurrence>,
  forkComments: ReadonlyArray<ForkCommentOccurrence>,
): ForkHygieneBaseline {
  const suppGrouped = new Map<string, SuppressionBaselineEntry>();
  for (const item of netSuppressions) {
    const key = suppressionKey(item);
    const existing = suppGrouped.get(key);
    if (existing) {
      suppGrouped.set(key, { ...existing, count: existing.count + 1 });
    } else {
      suppGrouped.set(key, {
        path: item.path,
        directive: item.directive,
        rule: item.rule,
        statementFingerprint: item.statementFingerprint,
        count: 1,
      });
    }
  }
  const commentGrouped = new Map<string, ForkCommentBaselineEntry>();
  for (const item of forkComments) {
    const key = forkCommentKey(item);
    const existing = commentGrouped.get(key);
    if (existing) {
      commentGrouped.set(key, { ...existing, count: existing.count + 1 });
    } else {
      commentGrouped.set(key, {
        path: item.path,
        fingerprint: item.fingerprint,
        count: 1,
      });
    }
  }
  const suppressions = [...suppGrouped.values()].sort((a, b) =>
    suppressionKey(a).localeCompare(suppressionKey(b)),
  );
  const sortedComments = [...commentGrouped.values()].sort((a, b) =>
    forkCommentKey(a).localeCompare(forkCommentKey(b)),
  );
  return { version: 1, suppressions, forkComments: sortedComments };
}

export interface RunHygieneOptions {
  readonly repoRoot: string;
  readonly mode: CheckMode;
  readonly baseRef?: string | undefined;
  readonly commitRef?: string | undefined;
  readonly baselinePath?: string | undefined;
  readonly trustedBaselineRef?: string | null | undefined;
  readonly allowBaselineExpansion?: boolean | undefined;
}

export const runForkHygieneCheck = Effect.fn("forkHygiene.check")(function* (
  options: RunHygieneOptions,
): Effect.fn.Return<
  HygieneCheckResult,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = options.repoRoot;
  const baseRef = options.baseRef ?? DEFAULT_BASE_REF;
  const baselineRelPath = options.baselinePath ?? DEFAULT_BASELINE_PATH;
  const candidateHeadRef = options.mode === "commit" ? (options.commitRef ?? "HEAD") : "HEAD";

  const baseExists = yield* runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  if (baseExists.status !== 0) {
    return {
      ok: false,
      baseRef,
      mergeBase: null,
      checkedFiles: [],
      violations: [
        {
          kind: "missing-base-ref",
          path: baselineRelPath,
          detail: `Base ref '${baseRef}' could not be resolved. Fetch upstream/origin main or pass --base-ref <ref>.`,
        },
      ],
      observedBaseline: emptyBaseline(),
    };
  }

  const mergeBaseResult = yield* runGit(repoRoot, ["merge-base", candidateHeadRef, baseRef]);
  const mergeBase = mergeBaseResult.stdout.trim();
  if (mergeBaseResult.status !== 0 || mergeBase.length === 0) {
    return {
      ok: false,
      baseRef,
      mergeBase: null,
      checkedFiles: [],
      violations: [
        {
          kind: "missing-base-ref",
          path: baselineRelPath,
          detail: `Could not compute merge-base between '${candidateHeadRef}' and '${baseRef}'. Ensure sufficient git history is fetched.`,
        },
      ],
      observedBaseline: emptyBaseline(),
    };
  }

  const readCandidateFile = Effect.fn("forkHygiene.readCandidateFile")(function* (relPath: string) {
    if (options.mode === "staged") {
      return yield* readGitBlob(repoRoot, `:${relPath}`);
    }
    if (options.mode === "commit") {
      return yield* readGitBlob(repoRoot, `${candidateHeadRef}:${relPath}`);
    }
    const fullPath = path.join(repoRoot, relPath);
    const stat = yield* fs.stat(fullPath).pipe(Effect.option);
    if (Option.isNone(stat) || stat.value.type !== "File") return null;
    const content = yield* fs.readFileString(fullPath).pipe(Effect.option);
    return Option.getOrNull(content);
  });

  const diffArgs =
    options.mode === "staged"
      ? [
          "diff",
          "--cached",
          "--find-renames",
          "--unified=0",
          "--no-ext-diff",
          "--no-textconv",
          mergeBase,
          "--",
        ]
      : options.mode === "commit"
        ? [
            "diff",
            "--find-renames",
            "--unified=0",
            "--no-ext-diff",
            "--no-textconv",
            mergeBase,
            candidateHeadRef,
            "--",
          ]
        : [
            "diff",
            "--find-renames",
            "--unified=0",
            "--no-ext-diff",
            "--no-textconv",
            mergeBase,
            "--",
          ];

  const diffResult = yield* runGit(repoRoot, diffArgs);
  if (diffResult.status !== 0) {
    return {
      ok: false,
      baseRef,
      mergeBase,
      checkedFiles: [],
      violations: [
        {
          kind: "missing-base-ref",
          path: baselineRelPath,
          detail: `git ${diffArgs.join(" ")} failed: ${diffResult.stderr.trim()}`,
        },
      ],
      observedBaseline: emptyBaseline(),
    };
  }

  const changedFiles = [...parseUnifiedZeroDiff(diffResult.stdout)];
  const trackedSet = new Set(changedFiles.map((entry) => entry.path));

  if (options.mode === "worktree") {
    const untrackedResult = yield* runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
    if (untrackedResult.status === 0) {
      for (const relPath of untrackedResult.stdout.split(/\r?\n/u).filter(Boolean)) {
        if (trackedSet.has(relPath)) continue;
        const content = yield* readCandidateFile(relPath);
        if (content === null) continue;
        const lineCount = content.split(/\r?\n/u).length;
        const addedLines = new Set<number>();
        for (let line = 1; line <= lineCount; line++) addedLines.add(line);
        changedFiles.push({
          path: relPath,
          oldPath: null,
          addedLines,
          isDeleted: false,
        });
        trackedSet.add(relPath);
      }
    }
  }

  const violations: Array<HygieneViolation> = [];

  const candidateBaselineRaw = yield* readCandidateFile(baselineRelPath);
  const candidateBaseline =
    candidateBaselineRaw !== null ? parseBaselineJson(candidateBaselineRaw) : emptyBaseline();

  let trustedBaseline: ForkHygieneBaseline | null = null;
  const trustedRef =
    options.trustedBaselineRef !== undefined
      ? options.trustedBaselineRef
      : options.mode === "staged"
        ? "HEAD"
        : null;
  if (trustedRef !== null) {
    const trustedRaw = yield* readGitBlob(repoRoot, `${trustedRef}:${baselineRelPath}`);
    if (trustedRaw !== null) {
      trustedBaseline = parseBaselineJson(trustedRaw);
      if (options.allowBaselineExpansion !== true) {
        violations.push(
          ...verifyBaselineNotExpanded(candidateBaseline, trustedBaseline, baselineRelPath),
        );
      }
    }
  }

  const activeBaseline =
    options.allowBaselineExpansion === true
      ? candidateBaseline
      : effectiveBaseline(candidateBaseline, trustedBaseline);
  const allowedSuppressions = baselineSuppressionMap(activeBaseline);
  const allowedForkComments = baselineCommentMap(activeBaseline);

  const allNetSuppressions: Array<SuppressionOccurrence> = [];
  const allForkComments: Array<ForkCommentOccurrence> = [];
  const checkedFiles: Array<string> = [];

  for (const file of changedFiles) {
    if (file.isDeleted) continue;
    if (!isJsTsPath(file.path) && !isShellPath(file.path)) continue;
    const candidateContent = yield* readCandidateFile(file.path);
    if (candidateContent === null) continue;
    checkedFiles.push(file.path);

    if (isJsTsPath(file.path)) {
      const candidateSuppressions = extractFileSuppressions(file.path, candidateContent);
      const baseBlobPath = file.oldPath ?? file.path;
      const baseContent =
        file.oldPath === null ? null : yield* readGitBlob(repoRoot, `${mergeBase}:${baseBlobPath}`);
      const baseSuppressions =
        baseContent === null ? [] : extractFileSuppressions(file.path, baseContent);
      const baseCounts = countMap(baseSuppressions, suppressionKey);
      const remainingBase = new Map(baseCounts);
      const netForFile: Array<SuppressionOccurrence> = [];
      for (const item of candidateSuppressions) {
        const key = suppressionKey(item);
        const carry = remainingBase.get(key) ?? 0;
        if (carry > 0) {
          remainingBase.set(key, carry - 1);
          continue;
        }
        netForFile.push(item);
        allNetSuppressions.push(item);
      }

      const seenPerKey = new Map<string, number>();
      for (const item of netForFile) {
        if (
          item.directive === "@ts-expect-error" &&
          TYPE_NEGATIVE_TEST_PATTERN.test(item.path) &&
          /@ts-expect-error\s+(?:--\s*)?\S/u.test(item.raw)
        ) {
          continue;
        }
        const key = suppressionKey(item);
        const ordinal = (seenPerKey.get(key) ?? 0) + 1;
        seenPerKey.set(key, ordinal);
        const allowed = allowedSuppressions.get(key) ?? 0;
        if (ordinal > allowed) {
          violations.push({
            kind: classifySuppressionViolationKind(item),
            path: item.path,
            line: item.startLine,
            detail: `Disallowed suppression '${item.directive} ${item.rule}' (#${item.statementFingerprint}) not covered by ${baselineRelPath}`,
          });
        }
      }
    }

    if (isForkOwnedPath(file.path)) {
      const comments = extractForkCommentsInAddedLines(
        file.path,
        candidateContent,
        file.addedLines,
      );
      allForkComments.push(...comments);
      const seenPerKey = new Map<string, number>();
      for (const comment of comments) {
        const key = forkCommentKey(comment);
        const ordinal = (seenPerKey.get(key) ?? 0) + 1;
        seenPerKey.set(key, ordinal);
        const allowed = allowedForkComments.get(key) ?? 0;
        if (ordinal > allowed) {
          violations.push({
            kind: "fork-explanatory-comment",
            path: comment.path,
            line: comment.startLine,
            detail: `New explanatory comment in fork-owned file (#${comment.fingerprint}): ${normalizeWhitespace(comment.raw).slice(0, 80)}`,
          });
        }
      }
    }
  }

  const observedBaseline = buildObservedBaseline(allNetSuppressions, allForkComments);

  return {
    ok: violations.length === 0,
    baseRef,
    mergeBase,
    checkedFiles,
    violations,
    observedBaseline,
  };
});
