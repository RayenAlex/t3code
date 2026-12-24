#!/usr/bin/env node
// Verifies that newly added or changed UI strings in GT catalogs and custom-dock copy files
// have genuine Chinese translations in zh.json and keep their placeholder tokens intact.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

interface CatalogPair {
  readonly name: string;
  readonly format: "gt" | "dock";
  readonly enPath: string;
  readonly zhPath: string;
}

interface ZhI18nViolation {
  readonly catalog: string;
  readonly key: string;
  readonly kind: "missing-in-zh" | "extra-in-zh" | "placeholder-mismatch" | "untranslated";
  readonly enValue?: unknown;
  readonly zhValue?: unknown;
  readonly detail: string;
}

interface ZhI18nCheckResult {
  readonly ok: boolean;
  readonly checkedCatalogs: number;
  readonly checkedKeys: number;
  readonly violations: ReadonlyArray<ZhI18nViolation>;
}

const CATALOG_PAIRS: ReadonlyArray<CatalogPair> = [
  {
    name: "apps/web",
    format: "gt",
    enPath: "apps/web/src/i18n/translations/en.json",
    zhPath: "apps/web/src/i18n/translations/zh.json",
  },
  {
    name: "apps/mobile",
    format: "gt",
    enPath: "apps/mobile/src/i18n/translations/en.json",
    zhPath: "apps/mobile/src/i18n/translations/zh.json",
  },
  {
    name: "apps/desktop",
    format: "gt",
    enPath: "apps/desktop/src/i18n/translations/en.json",
    zhPath: "apps/desktop/src/i18n/translations/zh.json",
  },
  {
    name: "custom-dock",
    format: "dock",
    enPath: "apps/web/src/custom-dock/copy/en.json",
    zhPath: "apps/web/src/custom-dock/copy/zh.json",
  },
];

const TECH_TERMS_ALLOWLIST = new Set([
  "agy",
  "alt",
  "android",
  "antigravity",
  "api",
  "apis",
  "ascii",
  "ast",
  "beta",
  "cas",
  "claude",
  "cli",
  "cmd",
  "code",
  "codex",
  "connect",
  "cpu",
  "cron",
  "css",
  "csv",
  "ctrl",
  "cursor",
  "diff",
  "dns",
  "electron",
  "enter",
  "eof",
  "esc",
  "etag",
  "gb",
  "gemini",
  "git",
  "glance",
  "glm",
  "glob",
  "gpu",
  "grok",
  "html",
  "http",
  "https",
  "id",
  "ids",
  "ios",
  "ip",
  "jar",
  "json",
  "jwt",
  "kb",
  "kiro",
  "labs",
  "linux",
  "lite",
  "macos",
  "markdown",
  "max",
  "mb",
  "mcp",
  "min",
  "mini",
  "modelspec",
  "monitor",
  "ms",
  "oauth",
  "ok",
  "oom",
  "opencode",
  "pdf",
  "png",
  "pr",
  "prd",
  "pro",
  "prototypestudio",
  "prs",
  "pty",
  "px",
  "ram",
  "regex",
  "runner",
  "session",
  "sha",
  "shift",
  "sqlite",
  "ssh",
  "ssl",
  "sso",
  "stderr",
  "stdin",
  "stdout",
  "svg",
  "t3",
  "tab",
  "thread",
  "threads",
  "tls",
  "tok",
  "token",
  "tokens",
  "toml",
  "tps",
  "tty",
  "url",
  "urls",
  "utf",
  "uuid",
  "vpn",
  "websocket",
  "windows",
  "workflows",
  "worktree",
  "worktrees",
  "ws",
  "wsl",
  "wss",
  "yaml",
]);

const CJK_RE = /[\u4e00-\u9fff]/;
const ICU_BRANCH_KINDS = new Set(["plural", "select", "selectordinal"]);

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  const decoded = decodeJsonRecord(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

function serializeJson(value: unknown, pretty = false): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

const gitExec = Effect.fn("zhI18n.gitExec")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd: repoRoot }));
      const chunks = yield* proc.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = yield* proc.exitCode;
      return exitCode === 0 ? chunks : null;
    }),
  ).pipe(Effect.orElseSucceed(() => null));
});

const readJsonFromDisk = Effect.fn("zhI18n.readJsonFromDisk")(function* (absPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(absPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;
  const raw = yield* fs.readFileString(absPath).pipe(Effect.orElseSucceed(() => null));
  return parseJsonRecord(raw);
});

const readJsonFromGit = Effect.fn("zhI18n.readJsonFromGit")(function* (
  repoRoot: string,
  spec: string,
) {
  const raw = yield* gitExec(repoRoot, ["show", spec]);
  return parseJsonRecord(raw);
});

function extractGtPlainText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    if (value.length === 1 && typeof value[0] === "string") return "";
    if (
      value.length === 3 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      ICU_BRANCH_KINDS.has(value[1]) &&
      typeof value[2] === "object"
    ) {
      const branches = value[2] as Record<string, unknown> | null;
      if (branches === null) return "";
      return Object.values(branches).map(extractGtPlainText).join(" ");
    }
    return value.map(extractGtPlainText).join(" ");
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("c" in record) return extractGtPlainText(record.c);
    return "";
  }
  return "";
}

function extractGtPlaceholderSet(value: unknown): Array<string> {
  const tokens = new Set<string>();
  const walk = (node: unknown) => {
    if (typeof node === "string" || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      if (node.length === 1 && typeof node[0] === "string") {
        tokens.add(`var:${node[0]}`);
        return;
      }
      if (
        node.length === 3 &&
        typeof node[0] === "string" &&
        typeof node[1] === "string" &&
        ICU_BRANCH_KINDS.has(node[1]) &&
        typeof node[2] === "object" &&
        node[2] !== null
      ) {
        tokens.add(`var:${node[0]}`);
        for (const branch of Object.values(node[2] as Record<string, unknown>)) {
          walk(branch);
        }
        return;
      }
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object") {
      const record = node as Record<string, unknown>;
      if ("i" in record && "v" in record) {
        tokens.add(`tag:${String(record.i)}:${String(record.v)}`);
      }
      if ("t" in record && "i" in record) {
        tokens.add(`el:${String(record.t)}:${String(record.i)}`);
        walk(record.c);
      }
    }
  };
  walk(value);
  return [...tokens].sort();
}

function extractDockPlaceholders(value: unknown): Array<string> {
  if (typeof value !== "string") return [];
  const matches = value.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...matches].sort();
}

function needsChineseTranslation(plainText: string): boolean {
  if (CJK_RE.test(plainText)) return false;
  const cleaned = plainText
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\{[a-zA-Z0-9_]+\}/g, " ")
    .replace(/(?:^|\s)\/[a-zA-Z0-9._/-]+/g, " ");
  const words = cleaned.match(/[A-Za-z][A-Za-z0-9']*/g) ?? [];
  const meaningful = words.filter((word) => {
    const normalized = word.toLowerCase().replace(/'s$/, "");
    if (normalized.length < 2) return false;
    if (/^r\d+$/.test(normalized)) return false;
    return !TECH_TERMS_ALLOWLIST.has(normalized);
  });
  return meaningful.length > 0;
}

const runZhI18nCheck = Effect.fn("zhI18n.run")(function* (options: {
  readonly repoRoot: string;
  readonly mode: "worktree" | "staged";
  readonly baseRef: string;
  readonly checkAll: boolean;
}) {
  const path = yield* Path.Path;
  const { repoRoot, mode, baseRef, checkAll } = options;
  const violations: Array<ZhI18nViolation> = [];
  let checkedCatalogs = 0;
  let checkedKeys = 0;

  const stagedRaw =
    mode === "staged" ? yield* gitExec(repoRoot, ["diff", "--cached", "--name-only"]) : null;
  const stagedSet =
    mode === "staged"
      ? new Set(
          (stagedRaw ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        )
      : null;

  for (const pair of CATALOG_PAIRS) {
    if (stagedSet !== null && !stagedSet.has(pair.enPath) && !stagedSet.has(pair.zhPath)) {
      continue;
    }

    const enCurrent =
      mode === "staged"
        ? ((yield* readJsonFromGit(repoRoot, `:${pair.enPath}`)) ??
          (yield* readJsonFromDisk(path.join(repoRoot, pair.enPath))))
        : yield* readJsonFromDisk(path.join(repoRoot, pair.enPath));
    const zhCurrent =
      mode === "staged"
        ? ((yield* readJsonFromGit(repoRoot, `:${pair.zhPath}`)) ??
          (yield* readJsonFromDisk(path.join(repoRoot, pair.zhPath))))
        : yield* readJsonFromDisk(path.join(repoRoot, pair.zhPath));

    if (enCurrent === null || zhCurrent === null) continue;
    checkedCatalogs += 1;

    const enBase = checkAll ? null : yield* readJsonFromGit(repoRoot, `${baseRef}:${pair.enPath}`);
    const zhBase = checkAll ? null : yield* readJsonFromGit(repoRoot, `${baseRef}:${pair.zhPath}`);

    const enKeys = Object.keys(enCurrent);
    const zhKeys = new Set(Object.keys(zhCurrent));

    if (pair.format === "dock") {
      for (const key of enKeys) {
        if (!zhKeys.has(key)) {
          violations.push({
            catalog: pair.name,
            key,
            kind: "missing-in-zh",
            enValue: enCurrent[key],
            detail: `Missing key "${key}" in ${pair.zhPath}`,
          });
        }
      }
      for (const key of zhKeys) {
        if (!Object.prototype.hasOwnProperty.call(enCurrent, key)) {
          violations.push({
            catalog: pair.name,
            key,
            kind: "extra-in-zh",
            zhValue: zhCurrent[key],
            detail: `Extra key "${key}" in ${pair.zhPath} not present in ${pair.enPath}`,
          });
        }
      }
    }

    for (const key of enKeys) {
      const enVal = enCurrent[key];
      const zhVal = zhCurrent[key];
      const isNewOrChanged =
        checkAll ||
        enBase === null ||
        zhBase === null ||
        !Object.prototype.hasOwnProperty.call(enBase, key) ||
        !Object.prototype.hasOwnProperty.call(zhBase, key) ||
        serializeJson(enBase[key]) !== serializeJson(enVal) ||
        serializeJson(zhBase[key]) !== serializeJson(zhVal);

      if (!isNewOrChanged) continue;
      checkedKeys += 1;

      if (!zhKeys.has(key)) {
        if (pair.format !== "dock") {
          violations.push({
            catalog: pair.name,
            key,
            kind: "missing-in-zh",
            enValue: enVal,
            detail: `Missing key "${key}" in ${pair.zhPath}`,
          });
        }
        continue;
      }

      const enPlaceholders =
        pair.format === "gt" ? extractGtPlaceholderSet(enVal) : extractDockPlaceholders(enVal);
      const zhPlaceholders =
        pair.format === "gt" ? extractGtPlaceholderSet(zhVal) : extractDockPlaceholders(zhVal);
      if (serializeJson(enPlaceholders) !== serializeJson(zhPlaceholders)) {
        violations.push({
          catalog: pair.name,
          key,
          kind: "placeholder-mismatch",
          enValue: enVal,
          zhValue: zhVal,
          detail: `Placeholder mismatch for "${key}": en=${serializeJson(enPlaceholders)} vs zh=${serializeJson(zhPlaceholders)}`,
        });
      }

      if (serializeJson(enVal) === serializeJson(zhVal)) {
        const plainText = pair.format === "gt" ? extractGtPlainText(enVal) : String(enVal);
        if (needsChineseTranslation(plainText)) {
          violations.push({
            catalog: pair.name,
            key,
            kind: "untranslated",
            enValue: enVal,
            zhValue: zhVal,
            detail: `Untranslated Chinese entry "${key}": ${serializeJson(plainText)}`,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedCatalogs,
    checkedKeys,
    violations,
  } satisfies ZhI18nCheckResult;
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const argv = process.argv.slice(2);
  let mode: "worktree" | "staged" = "worktree";
  let baseRef = "HEAD";
  let checkAll = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--staged") {
      mode = "staged";
    } else if (arg === "--worktree") {
      mode = "worktree";
    } else if (arg === "--all") {
      checkAll = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--base") {
      const next = argv[i + 1];
      if (!next) {
        yield* Console.error("--base requires a git ref");
        process.exitCode = 1;
        return;
      }
      baseRef = next;
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      yield* Console.log(
        "Usage: node scripts/check-zh-i18n.ts [--staged | --worktree] [--base <ref>] [--all] [--json]",
      );
      return;
    } else {
      yield* Console.error(`Unknown option: ${arg}`);
      process.exitCode = 1;
      return;
    }
  }

  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const result = yield* runZhI18nCheck({ repoRoot, mode, baseRef, checkAll });

  if (json) {
    yield* Console.log(serializeJson(result, true));
  } else if (result.ok) {
    yield* Console.log(
      `i18n:zh-check: pass (${mode}, base ${baseRef}, ${result.checkedCatalogs} catalog(s), ${result.checkedKeys} changed key(s))`,
    );
  } else {
    yield* Console.error(
      `i18n:zh-check: FAIL (${result.violations.length} violation(s) in ${mode} vs ${baseRef}):`,
    );
    for (const v of result.violations.slice(0, 40)) {
      yield* Console.error(`  - [${v.catalog}] [${v.kind}] ${v.detail}`);
    }
    if (result.violations.length > 40) {
      yield* Console.error(
        `  ... and ${result.violations.length - 40} more (rerun with --json for full list)`,
      );
    }
    yield* Console.error(
      "\nTranslate every listed key into Chinese in the corresponding zh.json before committing.",
    );
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
});

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
