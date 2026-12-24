// oxlint-disable-next-line effecttsgo/node-builtin-import -- Policy fingerprints use synchronous Node SHA-256.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
  | "invalid-diff"
  | "unreadable-file"
  | "missing-trusted-baseline"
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
  readonly isRegularFile: boolean;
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

function sha256Short(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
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

function parseSource(filePath: string, content: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForPath(filePath),
  );
}

export function extractJsTsComments(
  filePath: string,
  content: string,
): ReadonlyArray<ParsedComment> {
  return extractComments(parseSource(filePath, content));
}

function extractComments(sourceFile: ts.SourceFile): ReadonlyArray<ParsedComment> {
  const content = sourceFile.text;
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

function getFingerprintTargets(sourceFile: ts.SourceFile): ReadonlyMap<number, ts.Node> {
  const targets = new Map<number, ts.Node>();
  const visit = (node: ts.Node) => {
    if (ts.isStatement(node) || ts.isExpression(node) || ts.isObjectLiteralElementLike(node)) {
      const start = node.getStart(sourceFile);
      if (!targets.has(start)) {
        targets.set(start, ts.isJsxElement(node) ? node.openingElement : node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return targets;
}

function fingerprintTargetText(node: ts.Node, sourceFile: ts.SourceFile): string {
  const tokens: Array<string> = [];
  const visit = (child: ts.Node) => {
    const children = child.getChildren(sourceFile);
    if (children.length > 0) {
      children.forEach(visit);
    } else if (child.kind !== ts.SyntaxKind.SyntaxList) {
      tokens.push(child.getText(sourceFile));
    }
  };
  visit(node);
  return JSON.stringify(tokens);
}

function computeStatementFingerprint(
  lines: ReadonlyArray<string>,
  comments: ReadonlyArray<ParsedComment>,
  comment: ParsedComment,
  scope: SuppressionScope,
  multilineTarget?: (line: number) => string | undefined,
): string {
  if (scope === "same-line") {
    const lineText = lines[comment.startLine - 1] ?? "";
    const codeBefore = normalizeWhitespace(lineText.slice(0, comment.startColumn));
    const targetCode = codeBefore
      ? (multilineTarget?.(comment.startLine) ?? codeBefore)
      : "<empty>";
    return sha256Short(`same:${targetCode}`);
  }
  let targetCode = "<eof>";
  for (let lineNumber = comment.endLine + 1; lineNumber <= lines.length; lineNumber++) {
    if (isPureCommentLine(lineNumber, lines, comments)) continue;
    targetCode =
      (scope === "next-line" ? multilineTarget?.(lineNumber) : undefined) ??
      normalizeWhitespace(lines[lineNumber - 1] ?? "");
    break;
  }
  const prefix = scope === "file-or-range" ? "range" : "next";
  return sha256Short(`${prefix}:${targetCode}`);
}

function parseSuppressionsFromComment(
  filePath: string,
  comment: ParsedComment,
  lines: ReadonlyArray<string>,
  allComments: ReadonlyArray<ParsedComment>,
  multilineTarget: (line: number) => string | undefined,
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
    const statementFingerprint = computeStatementFingerprint(
      lines,
      allComments,
      comment,
      scope,
      multilineTarget,
    );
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
    const statementFingerprint = computeStatementFingerprint(
      lines,
      allComments,
      comment,
      scope,
      multilineTarget,
    );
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
    const statementFingerprint = computeStatementFingerprint(
      lines,
      allComments,
      comment,
      scope,
      multilineTarget,
    );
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
  const sourceFile = parseSource(filePath, content);
  const comments = extractComments(sourceFile);
  const lines = content.split(/\r?\n/u);
  let targets: ReadonlyMap<number, ts.Node> | undefined;
  const multilineTarget = (line: number): string | undefined => {
    targets ??= getFingerprintTargets(sourceFile);
    const lineText = lines[line - 1] ?? "";
    const position = sourceFile.getPositionOfLineAndCharacter(
      line - 1,
      lineText.length - lineText.trimStart().length,
    );
    const node = targets.get(position);
    if (
      node &&
      (ts.isJsxOpeningElement(node) ||
        ts.isJsxSelfClosingElement(node) ||
        sourceFile.getLineAndCharacterOfPosition(node.end).line >= line)
    ) {
      return fingerprintTargetText(node, sourceFile);
    }
    return undefined;
  };
  const result: Array<SuppressionOccurrence> = [];
  for (const comment of comments) {
    result.push(
      ...parseSuppressionsFromComment(filePath, comment, lines, comments, multilineTarget),
    );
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

function canonicalSuppressionDirectiveAndRule(
  directive: string,
  rule: string,
): readonly [directive: string, rule: string] {
  if (directive === "@effect-diagnostics" || directive === "@effect-diagnostics-next-line") {
    const normalizedRule = rule.replace(/:(?:off|warning|error|message|skip-file)$/u, "");
    if (/^[a-z][A-Za-z0-9]*$/u.test(normalizedRule)) {
      const kebab = normalizedRule.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
      return [
        directive === "@effect-diagnostics-next-line"
          ? "oxlint-disable-next-line"
          : "oxlint-disable",
        `effecttsgo/${kebab}`,
      ];
    }
  }
  return [directive, rule];
}

export function suppressionKey(entry: {
  readonly path: string;
  readonly directive: string;
  readonly rule: string;
  readonly statementFingerprint: string;
}): string {
  const [directive, rule] = canonicalSuppressionDirectiveAndRule(entry.directive, entry.rule);
  return `${entry.path}\0${directive}\0${rule}\0${entry.statementFingerprint}`;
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
  trusted: ForkHygieneBaseline,
): ForkHygieneBaseline {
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
  pathOutput?: "raw-diff" | "path-list",
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          pathOutput === undefined
            ? Stream.mkString(Stream.decodeText(handle.stdout))
            : Stream.runCollect(handle.stdout).pipe(
                Effect.flatMap((chunks) =>
                  Effect.try({
                    try: () => decodeGitPaths(Buffer.concat(chunks), pathOutput),
                    catch: () => "Git output contains a path with invalid UTF-8.",
                  }),
                ),
              ),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { status: exitCode, stdout, stderr };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ status: 1, stdout: "", stderr: String(error) })));
});

function decodeGitPaths(output: Buffer, format: "raw-diff" | "path-list"): string {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (format === "raw-diff") {
    const patchStart = output.indexOf("\0\0");
    if (patchStart !== -1) {
      return decoder.decode(output.subarray(0, patchStart)) + output.toString("utf8", patchStart);
    }
  }
  return decoder.decode(output);
}

const readGitBlob = Effect.fn("forkHygiene.readGitBlob")(function* (cwd: string, spec: string) {
  const result = yield* runGit(cwd, ["cat-file", "blob", spec]);
  return result.status === 0 ? result.stdout : null;
});

function quotePatchPath(path: string): string {
  const escaped = path.replace(/[\x01-\x1f"\\\x7f]/gu, (char) => {
    switch (char) {
      case "\x07":
        return "\\a";
      case "\b":
        return "\\b";
      case "\t":
        return "\\t";
      case "\n":
        return "\\n";
      case "\v":
        return "\\v";
      case "\f":
        return "\\f";
      case "\r":
        return "\\r";
      case '"':
      case "\\":
        return "\\" + char;
      default:
        return "\\" + char.charCodeAt(0).toString(8).padStart(3, "0");
    }
  });
  return escaped === path ? path : '"' + escaped + '"';
}

export function parseUnifiedZeroDiff(diffOutput: string): ReadonlyArray<ChangedFileDiff> {
  if (diffOutput === "") return [];
  const separator = diffOutput.indexOf("\0\0");
  if (separator === -1) throw new Error("Missing delimiter between Git raw records and patch");
  const raw = diffOutput.slice(0, separator).split("\0");
  const sections = diffOutput.slice(separator + 2).split(/(?:^|\n)diff --git /u);
  if (sections.shift() !== "") throw new Error("Unrecognized Git diff header");

  const files: Array<ChangedFileDiff> = [];
  let sectionIndex = 0;
  for (let index = 0; index < raw.length;) {
    const status = /^:\d{6} (\d{6}) [a-f0-9]+ [a-f0-9]+ ([ACDMRT])\d*$/u.exec(raw[index++]!);
    const firstPath = raw[index++];
    const path = status?.[2] === "R" || status?.[2] === "C" ? raw[index++] : firstPath;
    if (!status || !firstPath || !path) throw new Error("Unrecognized Git raw diff record");

    const header = quotePatchPath("a/" + firstPath) + " " + quotePatchPath("b/" + path);
    const takeSection = () => {
      const section = sections[sectionIndex++];
      if (section === undefined || !section.startsWith(header + "\n")) {
        throw new Error(`Unrecognized Git diff header for ${JSON.stringify(path)}`);
      }
      return section;
    };
    let section = takeSection();
    if (status[2] === "T") {
      const replacement = takeSection();
      if (
        !section.startsWith(header + "\ndeleted file mode ") ||
        !replacement.startsWith(header + "\nnew file mode ")
      ) {
        throw new Error(`Unrecognized Git type change for ${JSON.stringify(path)}`);
      }
      section = replacement;
    }
    const addedLines = new Set<number>();
    for (const hunk of section.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gmu)) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let offset = 0; offset < count; offset++) addedLines.add(start + offset);
    }
    files.push({
      path,
      oldPath: status[2] === "A" || status[2] === "T" ? null : firstPath,
      addedLines,
      isDeleted: status[2] === "D",
      isRegularFile: status[1] === "100644" || status[1] === "100755",
    });
  }
  if (sectionIndex !== sections.length) throw new Error("Unexpected Git diff header");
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
  readonly trustedBaselineRef?: string | undefined;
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

  const parents = [candidateHeadRef];
  if (options.mode === "staged") {
    const incoming = yield* runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "-q",
      "MERGE_HEAD^{commit}",
    ]);
    if (incoming.status === 0) parents.push(incoming.stdout.trim());
  }
  const mergeBaseResult = yield* runGit(repoRoot, ["merge-base", baseRef, ...parents]);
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
      return yield* readGitBlob(repoRoot, `:0:${relPath}`);
    }
    if (options.mode === "commit") {
      return yield* readGitBlob(repoRoot, `${candidateHeadRef}:${relPath}`);
    }
    const fullPath = path.join(repoRoot, relPath);
    const stat = yield* fs.lstat(fullPath).pipe(Effect.option);
    if (Option.isNone(stat) || stat.value.type !== "File") return null;
    const content = yield* fs.readFileString(fullPath).pipe(Effect.option);
    return Option.getOrNull(content);
  });

  const diffArgs = [
    "diff",
    ...(options.mode === "staged" ? ["--cached"] : []),
    "--find-renames",
    "--raw",
    "-z",
    "--patch",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    mergeBase,
    ...(options.mode === "commit" ? [candidateHeadRef] : []),
    "--",
  ];

  const diffResult = yield* runGit(repoRoot, diffArgs, "raw-diff");
  if (diffResult.status !== 0) {
    return {
      ok: false,
      baseRef,
      mergeBase,
      checkedFiles: [],
      violations: [
        {
          kind: "invalid-diff",
          path: baselineRelPath,
          detail: `git ${diffArgs.join(" ")} failed: ${diffResult.stderr.trim()}`,
        },
      ],
      observedBaseline: emptyBaseline(),
    };
  }

  const parsedDiff = yield* Effect.try({
    try: () => parseUnifiedZeroDiff(diffResult.stdout),
    catch: (error) => String(error),
  }).pipe(Effect.result);
  if (parsedDiff._tag === "Failure") {
    return {
      ok: false,
      baseRef,
      mergeBase,
      checkedFiles: [],
      violations: [{ kind: "invalid-diff", path: baselineRelPath, detail: parsedDiff.failure }],
      observedBaseline: emptyBaseline(),
    };
  }
  const changedFiles = [...parsedDiff.success];
  const violations: Array<HygieneViolation> = [];
  const untrackedPaths = new Set<string>();

  if (options.mode === "worktree") {
    const untrackedResult = yield* runGit(
      repoRoot,
      ["ls-files", "-z", "--others", "--exclude-standard"],
      "path-list",
    );
    if (untrackedResult.status !== 0) {
      violations.push({
        kind: "invalid-diff",
        path: baselineRelPath,
        detail: `Could not enumerate untracked paths: ${untrackedResult.stderr.trim()}`,
      });
    } else {
      const trackedPaths = new Set(changedFiles.map((file) => file.path));
      for (const relPath of untrackedResult.stdout.split("\0").filter(Boolean)) {
        if (trackedPaths.has(relPath)) continue;
        untrackedPaths.add(relPath);
        changedFiles.push({
          path: relPath,
          oldPath: null,
          addedLines: new Set(),
          isDeleted: false,
          isRegularFile: true,
        });
      }
    }
  }

  const candidateBaselineRaw = yield* readCandidateFile(baselineRelPath);
  if (
    candidateBaselineRaw === null &&
    changedFiles.some((file) => file.path === baselineRelPath && !file.isDeleted)
  ) {
    violations.push({
      kind: "unreadable-file",
      path: baselineRelPath,
      detail: `Could not read candidate baseline in ${options.mode} mode.`,
    });
  }
  const candidateBaseline =
    candidateBaselineRaw !== null ? parseBaselineJson(candidateBaselineRaw) : emptyBaseline();

  let trustedBaseline: ForkHygieneBaseline | null = null;
  if (options.allowBaselineExpansion !== true) {
    const trustedRef =
      options.trustedBaselineRef ?? (options.mode === "commit" ? `${candidateHeadRef}^1` : "HEAD");
    const trustedRaw = yield* readGitBlob(repoRoot, `${trustedRef}:${baselineRelPath}`);
    if (trustedRaw === null) {
      violations.push({
        kind: "missing-trusted-baseline",
        path: baselineRelPath,
        detail: `Trusted ref '${trustedRef}' does not contain '${baselineRelPath}'. A reviewed first introduction requires --bootstrap-baseline.`,
      });
    } else {
      trustedBaseline = parseBaselineJson(trustedRaw);
      violations.push(
        ...verifyBaselineNotExpanded(candidateBaseline, trustedBaseline, baselineRelPath),
      );
    }
  }

  const activeBaseline =
    options.allowBaselineExpansion === true
      ? candidateBaseline
      : effectiveBaseline(candidateBaseline, trustedBaseline ?? emptyBaseline());
  const allowedSuppressions = baselineSuppressionMap(activeBaseline);
  const allowedForkComments = baselineCommentMap(activeBaseline);

  const allNetSuppressions: Array<SuppressionOccurrence> = [];
  const allForkComments: Array<ForkCommentOccurrence> = [];
  const checkedFiles: Array<string> = [];

  for (const file of changedFiles) {
    if (file.isDeleted) continue;
    if (!isJsTsPath(file.path) && !isShellPath(file.path)) continue;
    const candidateContent = file.isRegularFile ? yield* readCandidateFile(file.path) : null;
    if (candidateContent === null) {
      violations.push({
        kind: "unreadable-file",
        path: file.path,
        detail: `Could not read changed path as a regular file in ${options.mode} mode.`,
      });
      continue;
    }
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
      const addedLines = untrackedPaths.has(file.path)
        ? new Set(candidateContent.split(/\r?\n/u).map((_, index) => index + 1))
        : file.addedLines;
      const comments = extractForkCommentsInAddedLines(file.path, candidateContent, addedLines);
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
