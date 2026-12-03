import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

export interface ParsedCodexConfigToml {
  readonly modelProvider?: string;
  readonly openaiBaseUrl?: string;
  readonly modelProviders: Readonly<
    Record<
      string,
      {
        readonly baseUrl?: string;
        readonly wireApi?: string;
        readonly envKey?: string;
        readonly experimentalBearerToken?: string;
        readonly httpHeaders?: Readonly<Record<string, string>>;
      }
    >
  >;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  return undefined;
}

function parseTomlKeySegment(segment: string): string {
  return parseTomlStringValue(segment) ?? segment.trim();
}

function splitTomlPath(raw: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ".") {
      if (current.trim()) parts.push(parseTomlKeySegment(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(parseTomlKeySegment(current));
  return parts;
}

function parseInlineStringTable(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const entries: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      entries.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current);
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const key = parseTomlKeySegment(entry.slice(0, eq));
    const val = parseTomlStringValue(entry.slice(eq + 1));
    if (key && val !== undefined) out[key] = val;
  }
  return out;
}

/** Parses the subset of Codex `config.toml` needed to route custom `model_providers`. */
export function parseCodexConfigToml(text: string): ParsedCodexConfigToml {
  let modelProvider: string | undefined;
  let openaiBaseUrl: string | undefined;
  const modelProviders: Record<
    string,
    {
      baseUrl?: string;
      wireApi?: string;
      envKey?: string;
      experimentalBearerToken?: string;
      httpHeaders?: Record<string, string>;
    }
  > = {};
  let section: ReadonlyArray<string> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
      section = splitTomlPath(line.slice(1, -1));
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const keyPath = splitTomlPath(line.slice(0, eq));
    if (keyPath.length === 0) continue;
    const fullPath = [...section, ...keyPath];
    const rhs = line.slice(eq + 1).trim();

    if (fullPath.length === 1) {
      const str = parseTomlStringValue(rhs);
      if (fullPath[0] === "model_provider" && str !== undefined) modelProvider = str;
      else if (fullPath[0] === "openai_base_url" && str !== undefined) openaiBaseUrl = str;
      continue;
    }
    if (fullPath[0] !== "model_providers" || fullPath.length < 3) continue;
    const providerId = fullPath[1]!;
    const entry = (modelProviders[providerId] ??= {});
    const field = fullPath[2]!;
    if (fullPath.length === 3) {
      if (field === "http_headers") {
        const inline = parseInlineStringTable(rhs);
        if (inline) entry.httpHeaders = { ...entry.httpHeaders, ...inline };
        continue;
      }
      const str = parseTomlStringValue(rhs);
      if (str === undefined) continue;
      if (field === "base_url") entry.baseUrl = str;
      else if (field === "wire_api") entry.wireApi = str;
      else if (field === "env_key") entry.envKey = str;
      else if (field === "experimental_bearer_token") entry.experimentalBearerToken = str;
    } else if (fullPath.length === 4 && field === "http_headers") {
      const str = parseTomlStringValue(rhs);
      if (str !== undefined) {
        entry.httpHeaders = { ...entry.httpHeaders, [fullPath[3]!]: str };
      }
    }
  }

  return {
    ...(modelProvider !== undefined ? { modelProvider } : {}),
    ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
    modelProviders,
  };
}

export function codexLaunchArgModelProvider(launchArgs: string | undefined): string | undefined {
  const tokens = tokenizeCliArgs(launchArgs);
  let override: string | undefined;
  for (let i = 0; i < tokens.length && tokens[i] !== "--"; i++) {
    const token = tokens[i]!;
    let expr: string | undefined;
    if (token === "-c" || token === "--config") {
      expr = tokens[++i];
    } else if (token.startsWith("-c=")) {
      expr = token.slice(3);
    } else if (token.startsWith("--config=")) {
      expr = token.slice("--config=".length);
    }
    if (!expr) continue;
    const eq = expr.indexOf("=");
    if (eq === -1) continue;
    if (expr.slice(0, eq).trim() === "model_provider") {
      const raw = expr.slice(eq + 1).trim();
      override = parseTomlStringValue(raw) ?? raw;
    }
  }
  return override;
}
