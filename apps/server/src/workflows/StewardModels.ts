import {
  ANTIGRAVITY_DEFAULT_MODEL,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
} from "@t3tools/contracts/model";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import { codexModelFamily, normalizeModelSlug } from "@t3tools/shared/model";

import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  resolveClaudeCatalogModel,
  resolveClaudeReportedModelSlug,
} from "../provider/ClaudeModelCatalog.ts";
import {
  canonicalizeAntigravityRelayModel,
  isAntigravityRelayModel,
} from "../provider/antigravityExternal/RelayCatalogue.ts";
import type { AgentModel } from "./WorkflowAgents.ts";

export interface SelectStewardModelInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly requested: AgentModel | undefined;
  readonly fallback: AgentModel | undefined;
  readonly candidates: ReadonlyArray<AgentModel>;
  readonly writers: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly audit: boolean;
  readonly fast: boolean;
  readonly consent: boolean;
}

export type SelectStewardModelResult =
  | {
      readonly kind: "selected";
      readonly model: AgentModel;
      readonly identity: string;
      readonly degraded: boolean;
    }
  | {
      readonly kind: "consent" | "unavailable";
      readonly reason: string;
    };

export type StewardProviderFailureKind = "quota" | "unavailable";

export interface SelectStewardRelayInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly candidates: ReadonlyArray<AgentModel>;
  readonly writers: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly audit: boolean;
  readonly fast: boolean;
}

interface ResolvedCandidate {
  readonly model: AgentModel;
  readonly identity: string;
  readonly instanceId: string;
  readonly driver: ProviderDriverKind;
  readonly instanceKey: string;
  readonly isPrimary: boolean;
}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const GROK_DRIVER = ProviderDriverKind.make("grok");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const KIRO_DRIVER = ProviderDriverKind.make("kiro");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const PI_DRIVER = ProviderDriverKind.make("pi");
const FX_DRIVER = ProviderDriverKind.make("fx");

const UNCONFIRMED_SENTINELS: ReadonlySet<string> = new Set([
  "default",
  "auto",
  "inherit",
  "__default__",
  ANTIGRAVITY_DEFAULT_MODEL,
]);

const CLAUDE_FAMILY_ALIASES: ReadonlySet<string> = new Set(["opus", "sonnet", "haiku", "fable"]);

const CLAUDE_DOT_VERSION_RE = /^(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)(?:-\d{8})?$/;
const CLAUDE_DATED_RE = /^(claude-(?:opus|sonnet|haiku|fable)-.+)-\d{8}$/;
const CLAUDE_THINKING_RE = /^((?:claude-)?(?:opus|sonnet|haiku|fable)-.+)-thinking$/;
const GEMINI_THINKING_SUFFIX_RE = /^(gemini-.+)-(?:high|medium|low|xhigh|minimal)$/;
const ANTIGRAVITY_THINKING_SUFFIX_RE = /^(.+)-(?:high|medium|low|xhigh|max|minimal)$/i;
const FX_BACKEND_PREFIX_RE = /^([a-z0-9_-]+):(.+)$/i;
const KNOWN_BACKEND_COLON_PREFIX_RE =
  /^(?:anthropic|openai|google|codex|claude|gemini|vertex|bedrock|openrouter):(.+)$/i;

function stripContextWindowSuffix(value: string): string {
  return value.replace(/\[[^\]]*\]$/, "").trim();
}

// Bedrock adds region/vendor prefixes and `-v1:0`; Vertex appends `@<date>`.
function stripClaudeBackendDecoration(wireModel: string): string {
  return wireModel
    .replace(/^(?:[a-z0-9-]+\.)?anthropic\./i, "")
    .replace(/-v\d+(?::\d+)?$/i, "")
    .replace(/@[^@]*$/, "");
}

function isOpaqueSentinel(value: string): boolean {
  const lowered = value.trim().toLowerCase();
  return (
    lowered.length === 0 ||
    UNCONFIRMED_SENTINELS.has(lowered) ||
    isAntigravityRelayModel(canonicalizeAntigravityRelayModel(lowered))
  );
}

function hasSlashPair(slug: string): boolean {
  const separator = slug.indexOf("/");
  return separator > 0 && separator < slug.length - 1;
}

function instanceKeyOf(instanceId: string, slug: string): string {
  return `${instanceId}\0${slug.toLowerCase()}`;
}

function isProviderActive(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated" &&
    provider.compatibilityAdvisory?.status !== "broken" &&
    provider.models.length > 0
  );
}

function isCatalogModelActive(provider: ServerProvider, model: ServerProviderModel): boolean {
  if (model.subProvider === undefined) return true;
  const subProvider = provider.subProviders?.find((entry) => entry.name === model.subProvider);
  return subProvider?.unavailableReason === undefined;
}

function findModelBySlugOrAlias(
  models: ReadonlyArray<ServerProviderModel>,
  value: string,
): ServerProviderModel | undefined {
  const lowered = value.toLowerCase();
  return (
    models.find((model) => model.slug === value) ??
    models.find((model) => model.slug.toLowerCase() === lowered) ??
    models.find((model) => model.aliases?.some((alias) => alias.toLowerCase() === lowered))
  );
}

function findAntigravityFamily(
  models: ReadonlyArray<ServerProviderModel>,
  value: string,
): ServerProviderModel | undefined {
  const match = ANTIGRAVITY_THINKING_SUFFIX_RE.exec(value);
  if (!match?.[1]) return undefined;
  return findModelBySlugOrAlias(models, match[1]);
}

function buildLiveClaudeCatalog(models: ReadonlyArray<ServerProviderModel>): ClaudeModelCatalog {
  return {
    models: models.map((model) => ({ model, runtime: {}, compatibility: {} })),
  };
}

function resolveCatalogEntry(
  provider: ServerProvider,
  activeModels: ReadonlyArray<ServerProviderModel>,
  rawModel: string,
): { readonly catalogModel: ServerProviderModel; readonly identitySource: string } | undefined {
  const lowered = rawModel.toLowerCase();

  switch (provider.driver) {
    case CLAUDE_DRIVER: {
      if (isOpaqueSentinel(rawModel)) return undefined;
      const liveCatalog = buildLiveClaudeCatalog(activeModels);
      const stripped = stripContextWindowSuffix(rawModel);
      const undecorated = stripClaudeBackendDecoration(stripped);
      const undated = undecorated.replace(/-\d{8}$/, "");
      const probes = [rawModel, stripped, undecorated, undated];

      let matched: ServerProviderModel | undefined;
      for (const probe of probes) {
        if (!probe) continue;
        matched =
          resolveClaudeCatalogModel(liveCatalog, probe)?.model ??
          findModelBySlugOrAlias(activeModels, probe);
        if (matched !== undefined) break;
      }

      if (matched === undefined) {
        for (const probe of probes) {
          if (!probe) continue;
          const bundled =
            resolveClaudeCatalogModel(BUNDLED_CLAUDE_MODEL_CATALOG, probe) ??
            resolveClaudeCatalogModel(
              BUNDLED_CLAUDE_MODEL_CATALOG,
              resolveClaudeReportedModelSlug(BUNDLED_CLAUDE_MODEL_CATALOG, probe),
            );
          if (bundled !== undefined) {
            matched = findModelBySlugOrAlias(activeModels, bundled.model.slug);
            if (matched !== undefined) break;
          }
        }
      }

      if (matched === undefined) return undefined;
      if (
        matched.isCustom &&
        CLAUDE_FAMILY_ALIASES.has(stripContextWindowSuffix(matched.slug).toLowerCase())
      ) {
        return undefined;
      }
      return { catalogModel: matched, identitySource: matched.slug };
    }

    case CODEX_DRIVER: {
      if (isOpaqueSentinel(rawModel)) return undefined;
      const direct = findModelBySlugOrAlias(activeModels, rawModel);
      if (direct !== undefined) {
        return { catalogModel: direct, identitySource: direct.slug };
      }
      const normalized = normalizeModelSlug(rawModel, CODEX_DRIVER);
      if (normalized !== null) {
        const byNormalized = findModelBySlugOrAlias(activeModels, normalized);
        if (byNormalized !== undefined) {
          return { catalogModel: byNormalized, identitySource: byNormalized.slug };
        }
        const targetFamily = codexModelFamily(normalized.toLowerCase());
        const byFamily = activeModels.find(
          (model) => codexModelFamily(model.slug.toLowerCase()) === targetFamily,
        );
        if (byFamily !== undefined) {
          return { catalogModel: byFamily, identitySource: byFamily.slug };
        }
      }
      return undefined;
    }

    case CURSOR_DRIVER:
    case GROK_DRIVER: {
      if (isOpaqueSentinel(rawModel)) return undefined;
      const direct = findModelBySlugOrAlias(activeModels, rawModel);
      if (direct !== undefined) {
        return { catalogModel: direct, identitySource: direct.slug };
      }
      const normalized = normalizeModelSlug(rawModel, CURSOR_DRIVER);
      if (normalized !== null) {
        const byNormalized = findModelBySlugOrAlias(activeModels, normalized);
        if (byNormalized !== undefined) {
          return { catalogModel: byNormalized, identitySource: byNormalized.slug };
        }
      }
      return undefined;
    }

    case ANTIGRAVITY_DRIVER: {
      if (isAntigravityRelayModel(canonicalizeAntigravityRelayModel(lowered))) return undefined;
      let matched: ServerProviderModel | undefined;
      if (lowered === ANTIGRAVITY_DEFAULT_MODEL || lowered === "default") {
        matched =
          activeModels.find((model) =>
            model.aliases?.some((alias) => alias.toLowerCase() === ANTIGRAVITY_DEFAULT_MODEL),
          ) ?? activeModels.find((model) => model.isDefault === true);
      } else {
        if (isOpaqueSentinel(rawModel)) return undefined;
        matched =
          findModelBySlugOrAlias(activeModels, rawModel) ??
          findAntigravityFamily(activeModels, rawModel);
      }
      if (matched === undefined) return undefined;
      if (isAntigravityRelayModel(canonicalizeAntigravityRelayModel(matched.slug.toLowerCase()))) {
        return undefined;
      }
      if (isOpaqueSentinel(matched.slug)) return undefined;
      return { catalogModel: matched, identitySource: matched.slug };
    }

    case KIRO_DRIVER: {
      if (lowered === "auto" || lowered === "__default__" || lowered === "inherit") {
        return undefined;
      }
      const matched = findModelBySlugOrAlias(activeModels, rawModel);
      if (matched === undefined) return undefined;
      if (matched.slug.toLowerCase() === "default") {
        const concreteDefault = matched.aliases?.[0]?.trim();
        if (!concreteDefault || isOpaqueSentinel(concreteDefault)) return undefined;
        return { catalogModel: matched, identitySource: concreteDefault };
      }
      if (isOpaqueSentinel(matched.slug)) return undefined;
      return { catalogModel: matched, identitySource: matched.slug };
    }

    case OPENCODE_DRIVER:
    case PI_DRIVER: {
      if (isOpaqueSentinel(rawModel)) return undefined;
      const matched = findModelBySlugOrAlias(activeModels, rawModel);
      if (matched === undefined || !hasSlashPair(matched.slug)) return undefined;
      return { catalogModel: matched, identitySource: matched.slug };
    }

    default: {
      const matched = findModelBySlugOrAlias(activeModels, rawModel);
      if (matched === undefined) return undefined;
      if (isOpaqueSentinel(matched.slug)) return undefined;
      return { catalogModel: matched, identitySource: matched.slug };
    }
  }
}

function canonicalizeModelIdentity(
  rawId: string,
  driver: ProviderDriverKind | undefined,
): string | undefined {
  let value = stripContextWindowSuffix(rawId.trim());
  if (value.length === 0 || isOpaqueSentinel(value)) return undefined;

  if (driver === FX_DRIVER) {
    const fxMatch = FX_BACKEND_PREFIX_RE.exec(value);
    if (fxMatch?.[2]) value = fxMatch[2].trim();
  } else if (!value.includes("/") && !value.includes("\\")) {
    const doubleColon = value.indexOf("::");
    if (doubleColon > 0 && doubleColon + 2 < value.length) {
      value = value.slice(doubleColon + 2).trim();
    } else {
      const backendMatch = KNOWN_BACKEND_COLON_PREFIX_RE.exec(value);
      if (backendMatch?.[1]) value = backendMatch[1].trim();
    }
  }

  const segments = value.split(/[\\/]/).filter((part) => part.trim().length > 0);
  if (segments.length > 0) {
    value = segments[segments.length - 1]!.trim();
  }

  value = stripContextWindowSuffix(stripClaudeBackendDecoration(value));
  value = codexModelFamily(value.toLowerCase());
  if (value.length === 0 || isOpaqueSentinel(value) || CLAUDE_FAMILY_ALIASES.has(value)) {
    return undefined;
  }

  if (driver !== undefined) {
    value = normalizeModelSlug(value, driver) ?? value;
  }
  const codexAlias = MODEL_SLUG_ALIASES_BY_PROVIDER[CODEX_DRIVER]?.[value];
  if (typeof codexAlias === "string") value = codexAlias;
  const cursorAlias = MODEL_SLUG_ALIASES_BY_PROVIDER[CURSOR_DRIVER]?.[value];
  if (typeof cursorAlias === "string") value = cursorAlias;

  const thinkingMatch = CLAUDE_THINKING_RE.exec(value);
  if (thinkingMatch?.[1]) {
    value = thinkingMatch[1];
  }

  if (!CLAUDE_FAMILY_ALIASES.has(value)) {
    value = resolveClaudeReportedModelSlug(BUNDLED_CLAUDE_MODEL_CATALOG, value).toLowerCase();
  }

  const dotMatch = CLAUDE_DOT_VERSION_RE.exec(value);
  if (dotMatch) {
    value = `${dotMatch[1]}-${dotMatch[2]}`;
  } else {
    const datedMatch = CLAUDE_DATED_RE.exec(value);
    if (datedMatch?.[1]) value = datedMatch[1];
  }

  const geminiMatch = GEMINI_THINKING_SUFFIX_RE.exec(value);
  if (geminiMatch?.[1]) {
    value = geminiMatch[1];
  }

  if (value.length === 0 || isOpaqueSentinel(value) || CLAUDE_FAMILY_ALIASES.has(value)) {
    return undefined;
  }
  return value;
}

function resolveCandidateModel(
  candidate: AgentModel,
  providerById: ReadonlyMap<string, ServerProvider>,
  isPrimary: boolean,
):
  | { readonly ok: true; readonly value: ResolvedCandidate }
  | { readonly ok: false; readonly reason: string } {
  const provider = providerById.get(candidate.instanceId);
  if (provider === undefined) {
    return { ok: false, reason: `Provider instance '${candidate.instanceId}' was not found.` };
  }
  if (!isProviderActive(provider)) {
    return { ok: false, reason: `Provider instance '${candidate.instanceId}' is not active.` };
  }
  const rawModel = candidate.model.trim();
  if (rawModel.length === 0) {
    return { ok: false, reason: `Model for '${candidate.instanceId}' is empty.` };
  }
  const activeModels = provider.models.filter((model) => isCatalogModelActive(provider, model));
  const resolved = resolveCatalogEntry(provider, activeModels, rawModel);
  if (resolved === undefined) {
    return {
      ok: false,
      reason: `Model '${rawModel}' on '${candidate.instanceId}' is unavailable or has an unconfirmed identity.`,
    };
  }
  const identity = canonicalizeModelIdentity(resolved.identitySource, provider.driver);
  if (identity === undefined) {
    return {
      ok: false,
      reason: `Model '${rawModel}' on '${candidate.instanceId}' has an unconfirmed identity.`,
    };
  }
  const model: AgentModel = {
    instanceId: candidate.instanceId,
    model: resolved.catalogModel.slug,
    ...(candidate.options !== undefined ? { options: candidate.options } : {}),
  };
  return {
    ok: true,
    value: {
      model,
      identity,
      instanceId: candidate.instanceId,
      driver: provider.driver,
      instanceKey: instanceKeyOf(candidate.instanceId, resolved.catalogModel.slug),
      isPrimary,
    },
  };
}

interface ParsedHistory {
  readonly identities: ReadonlySet<string>;
  readonly softIdentities: ReadonlySet<string>;
  readonly instanceKeys: ReadonlySet<string>;
  readonly drivers: ReadonlySet<ProviderDriverKind>;
  readonly instanceIds: ReadonlySet<string>;
  readonly hasUnconfirmed: boolean;
}

function parseInstanceScopedHistory(
  trimmed: string,
  providerById: ReadonlyMap<string, ServerProvider>,
): { readonly provider: ServerProvider; readonly rawModel: string } | undefined {
  const doubleColon = trimmed.indexOf("::");
  if (doubleColon > 0) {
    const provider = providerById.get(trimmed.slice(0, doubleColon));
    if (provider !== undefined) {
      return { provider, rawModel: trimmed.slice(doubleColon + 2).trim() };
    }
  }
  const singleColon = trimmed.indexOf(":");
  if (singleColon > 0) {
    const provider = providerById.get(trimmed.slice(0, singleColon));
    if (provider !== undefined) {
      return { provider, rawModel: trimmed.slice(singleColon + 1).trim() };
    }
  }
  return undefined;
}

function resolveUniqueProviderAlias(
  raw: string,
  providers: ReadonlyArray<ServerProvider>,
): string | undefined {
  const lowered = raw.toLowerCase();
  const matches = new Set<string>();
  for (const provider of providers) {
    for (const model of provider.models) {
      if (model.isCustom) continue;
      if (!model.aliases?.some((alias) => alias.toLowerCase() === lowered)) continue;
      const identity = canonicalizeModelIdentity(model.slug, provider.driver);
      if (identity !== undefined) matches.add(identity);
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

function parseHistory(
  entries: ReadonlyArray<string>,
  providers: ReadonlyArray<ServerProvider>,
  providerById: ReadonlyMap<string, ServerProvider>,
  relay?: "failure" | "writer",
): ParsedHistory {
  const identities = new Set<string>();
  const softIdentities = new Set<string>();
  const instanceKeys = new Set<string>();
  const drivers = new Set<ProviderDriverKind>();
  const instanceIds = new Set<string>();
  let hasUnconfirmed = false;

  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      hasUnconfirmed = true;
      continue;
    }

    const scoped = parseInstanceScopedHistory(trimmed, providerById);
    if (scoped !== undefined) {
      drivers.add(scoped.provider.driver);
      instanceIds.add(scoped.provider.instanceId);
      const catalogResolved = resolveCatalogEntry(
        scoped.provider,
        scoped.provider.models,
        scoped.rawModel,
      );
      const identity =
        catalogResolved !== undefined
          ? canonicalizeModelIdentity(catalogResolved.identitySource, scoped.provider.driver)
          : canonicalizeModelIdentity(scoped.rawModel, scoped.provider.driver);
      if (identity === undefined) {
        hasUnconfirmed = true;
        continue;
      }
      softIdentities.add(identity);
      const slug = catalogResolved?.catalogModel.slug ?? scoped.rawModel;
      instanceKeys.add(instanceKeyOf(scoped.provider.instanceId, slug));
      if (relay) instanceKeys.add(instanceKeyOf(scoped.provider.instanceId, identity));
      continue;
    }

    if (isOpaqueSentinel(trimmed)) {
      hasUnconfirmed = true;
      continue;
    }

    if (relay) {
      const matches = resolveProviderAliasIdentities(trimmed, providers);
      if (matches.size > 1 && relay === "writer") hasUnconfirmed = true;
      for (const match of matches) {
        identities.add(match);
        softIdentities.add(match);
      }
      if (matches.size && canonicalizeModelIdentity(trimmed, undefined) === undefined) continue;
    }
    const identity =
      canonicalizeModelIdentity(trimmed, undefined) ??
      resolveUniqueProviderAlias(trimmed, providers);
    if (identity === undefined) {
      hasUnconfirmed = true;
      continue;
    }
    identities.add(identity);
    softIdentities.add(identity);
  }

  return { identities, softIdentities, instanceKeys, drivers, instanceIds, hasUnconfirmed };
}

function rankAfterFailure(
  alive: ReadonlyArray<ResolvedCandidate>,
  failedHistory: ParsedHistory,
  primary: ResolvedCandidate | undefined,
): ReadonlyArray<ResolvedCandidate> {
  if (
    failedHistory.identities.size === 0 &&
    failedHistory.instanceKeys.size === 0 &&
    failedHistory.softIdentities.size === 0
  ) {
    return alive;
  }

  const failedDrivers = new Set<ProviderDriverKind>(failedHistory.drivers);
  const failedInstances = new Set<string>(failedHistory.instanceIds);
  if (
    primary !== undefined &&
    (failedHistory.identities.has(primary.identity) ||
      failedHistory.instanceKeys.has(primary.instanceKey))
  ) {
    failedDrivers.add(primary.driver);
    failedInstances.add(primary.instanceId);
  }

  const tierOf = (entry: ResolvedCandidate): number => {
    if (failedHistory.softIdentities.has(entry.identity)) return 3;
    if (entry.isPrimary) return 0;
    const sameDriver = failedDrivers.has(entry.driver);
    const sameInstance = failedInstances.has(entry.instanceId);
    if (!sameDriver && !sameInstance) return 0;
    if (!sameInstance) return 1;
    return 2;
  };

  return alive
    .map((entry, index) => ({ entry, index, tier: tierOf(entry) }))
    .toSorted((left, right) => left.tier - right.tier || left.index - right.index)
    .map(({ entry }) => entry);
}

export function selectStewardModel(input: SelectStewardModelInput): SelectStewardModelResult {
  const primaryInput = input.requested ?? input.fallback;
  const rawAuthorized: ReadonlyArray<{
    readonly candidate: AgentModel;
    readonly isPrimary: boolean;
  }> =
    primaryInput === undefined
      ? input.candidates.map((candidate) => ({ candidate, isPrimary: false }))
      : [
          { candidate: primaryInput, isPrimary: true },
          ...input.candidates.map((candidate) => ({ candidate, isPrimary: false })),
        ];

  if (rawAuthorized.length === 0) {
    return {
      kind: "unavailable",
      reason: "No requested, fallback, or authorized candidate model was provided.",
    };
  }

  const providerById = new Map<string, ServerProvider>(
    input.providers.map((provider) => [provider.instanceId, provider] as const),
  );

  const usable: Array<ResolvedCandidate> = [];
  const seenInstanceKeys = new Set<string>();
  const rejections: Array<string> = [];
  let primaryResolved: ResolvedCandidate | undefined;

  for (const { candidate, isPrimary } of rawAuthorized) {
    const resolved = resolveCandidateModel(candidate, providerById, isPrimary);
    if (!resolved.ok) {
      rejections.push(resolved.reason);
      continue;
    }
    if (isPrimary) {
      primaryResolved = resolved.value;
    }
    if (seenInstanceKeys.has(resolved.value.instanceKey)) {
      continue;
    }
    seenInstanceKeys.add(resolved.value.instanceKey);
    usable.push(resolved.value);
  }

  if (usable.length === 0) {
    return {
      kind: "unavailable",
      reason: rejections[0] ?? "No active authorized model with a confirmed identity is available.",
    };
  }

  const failedHistory = parseHistory(input.failed, input.providers, providerById);
  const alive = usable.filter(
    (entry) =>
      !failedHistory.identities.has(entry.identity) &&
      !failedHistory.instanceKeys.has(entry.instanceKey),
  );

  if (alive.length === 0) {
    return {
      kind: "unavailable",
      reason: "All active authorized models have already failed.",
    };
  }

  const ranked = rankAfterFailure(alive, failedHistory, primaryResolved);

  if (!input.audit) {
    const chosen = ranked[0]!;
    return {
      kind: "selected",
      model: chosen.model,
      identity: chosen.identity,
      degraded: false,
    };
  }

  const writerHistory = parseHistory(input.writers, input.providers, providerById);
  const writerIdentities = writerHistory.softIdentities;

  if (input.fast) {
    const chosen =
      primaryResolved !== undefined && ranked.some((entry) => entry === primaryResolved)
        ? primaryResolved
        : !writerHistory.hasUnconfirmed
          ? (ranked.find((entry) => !writerIdentities.has(entry.identity)) ?? ranked[0]!)
          : ranked[0]!;
    return {
      kind: "selected",
      model: chosen.model,
      identity: chosen.identity,
      degraded: writerHistory.hasUnconfirmed || writerIdentities.has(chosen.identity),
    };
  }

  if (writerHistory.hasUnconfirmed) {
    return {
      kind: "unavailable",
      reason:
        "Independent audit cannot verify heterogeneity because a historical writer has an unconfirmed model identity.",
    };
  }

  const heterogeneous = ranked.filter((entry) => !writerIdentities.has(entry.identity));
  if (heterogeneous.length > 0) {
    const chosen = heterogeneous[0]!;
    return {
      kind: "selected",
      model: chosen.model,
      identity: chosen.identity,
      degraded: false,
    };
  }

  const distinctIdentities = new Set(ranked.map((entry) => entry.identity));
  if (distinctIdentities.size !== 1) {
    return {
      kind: "unavailable",
      reason:
        "No heterogeneous model is available for independent audit, and multiple real model identities remain active.",
    };
  }

  const remaining = ranked[0]!;
  if (!input.consent) {
    return {
      kind: "consent",
      reason: `Only one real model identity (${remaining.identity}) remains and it previously wrote code; explicit consent is required for same-source audit.`,
    };
  }

  return {
    kind: "selected",
    model: remaining.model,
    identity: remaining.identity,
    degraded: true,
  };
}

const MULTI_VENDOR_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  CURSOR_DRIVER,
  OPENCODE_DRIVER,
  PI_DRIVER,
  FX_DRIVER,
]);

const NO_RELAY = [
  /launch outcome unknown|workspace|agent's turn was stopped|none accepted|control superseded|cancelled|aborted by user/,
  /\b(?:401|403|forbidden|unauthorized|unauthenticated|permission denied|permission error|validation error|sign in|invalid api key)\b/,
  /\b(?:command|shell|mcp|tool execution|assertionerror|vitest|tests? failed|exit code|eagain|resource temporarily unavailable)\b/,
  /\bfail\s+\S+\.(?:spec|test)\.|鉴权失败|工作区|命令失败|测试失败|用户停止/,
];

const QUOTA_ERRORS = [
  /\b(?:usage limit|usagelimitexceeded|rate limit(?:ed)?|insufficient quota|quota (?:exceeded|exhausted|reached)|resource exhausted|too many requests)\b/,
  /\b(?:reached|exceeded|hit)\b.{0,60}\b(?:quota|spending limit)\b/,
  /\b(?:weekly|daily|monthly|spend|spending) limit (?:reached|exceeded)\b/,
  /credit balance is too low|insufficient credits|out of credits|402 payment required|are cooling down/,
  /(?:额度|配额)(?:已)?(?:耗尽|用尽|不足|超限)|超出配额|达到使用限额|触发限流/,
];

const SERVICE_ERRORS = [
  /\b(?:overloaded|at capacity|no capacity available|service unavailable|bad gateway|internal server error|api server error)\b/,
  /\b(?:service|provider|model|upstream) (?:is )?(?:(?:currently|temporarily) unavailable|down for maintenance)\b/,
  /server had an error while processing your request|internal error encountered|504 gateway timeout|status: (?:unavailable|internal)\b/,
  /(?:服务|模型|上游|服务器)(?:暂时|当前)?(?:不可用|过载|繁忙|容量不足)|服务端内部故障/,
];

export function classifyStewardProviderFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "message" | "verificationUrl">,
): StewardProviderFailureKind | undefined {
  if (
    failure.verificationUrl ||
    failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE ||
    failure.class === "permission_error" ||
    failure.class === "validation_error"
  )
    return undefined;
  const code = failure.code?.trim().toUpperCase();
  if (
    code &&
    ["401", "403", "UNAUTHENTICATED", "PERMISSION_DENIED", "INVALID_API_KEY"].includes(code)
  )
    return undefined;
  if (failure.class === "usage_limit") return "quota";
  const diagnostic = `${code ?? ""} ${failure.message}`
    .toLowerCase()
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!diagnostic || NO_RELAY.some((pattern) => pattern.test(diagnostic))) return undefined;
  const status =
    code && /^\d{3}$/.test(code)
      ? code
      : /\b(?:http(?:\/\d\.\d)?(?: ?status(?: ?code)?)?|api error|error)[:= ]+(\d{3})\b/.exec(
          diagnostic,
        )?.[1];
  if (status === "429" || QUOTA_ERRORS.some((pattern) => pattern.test(diagnostic))) return "quota";
  if (
    code === "UNAVAILABLE" ||
    (status && ["500", "502", "503", "504", "529"].includes(status)) ||
    SERVICE_ERRORS.some((pattern) => pattern.test(diagnostic))
  )
    return "unavailable";
  return undefined;
}

function resolveProviderAliasIdentities(
  raw: string,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlySet<string> {
  const lowered = stripContextWindowSuffix(raw).toLowerCase();
  if (lowered.length === 0) return new Set();
  const matches = new Set<string>();
  for (const provider of providers) {
    for (const model of provider.models) {
      if (model.isCustom) continue;
      if (model.slug.toLowerCase() === lowered) return new Set();
      if (!model.aliases?.some((alias) => alias.toLowerCase() === lowered)) continue;
      const identity = canonicalizeModelIdentity(model.slug, provider.driver);
      if (identity !== undefined) matches.add(identity);
    }
  }
  return matches;
}

function providersHostingIdentity(
  providers: ReadonlyArray<ServerProvider>,
  identity: string,
): ReadonlyArray<ServerProvider> {
  const singleVendor: Array<ServerProvider> = [];
  const multiVendor: Array<ServerProvider> = [];
  for (const provider of providers) {
    const hosts = provider.models.some((model) => {
      if (model.isCustom) return false;
      const source =
        provider.driver === KIRO_DRIVER && model.slug.toLowerCase() === "default"
          ? model.aliases?.[0]?.trim()
          : model.slug;
      if (source === undefined) return false;
      return canonicalizeModelIdentity(source, provider.driver) === identity;
    });
    if (!hosts) continue;
    if (MULTI_VENDOR_DRIVERS.has(provider.driver)) {
      multiVendor.push(provider);
    } else {
      singleVendor.push(provider);
    }
  }
  return singleVendor.length > 0 ? singleVendor : multiVendor;
}

function rankRelayAfterFailure(
  alive: ReadonlyArray<ResolvedCandidate>,
  rejected: ReadonlyArray<ResolvedCandidate>,
  failedHistory: ParsedHistory,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ResolvedCandidate> {
  if (
    failedHistory.identities.size === 0 &&
    failedHistory.instanceKeys.size === 0 &&
    failedHistory.softIdentities.size === 0
  ) {
    return alive;
  }

  const failedDrivers = new Set<ProviderDriverKind>(failedHistory.drivers);
  const failedInstances = new Set<string>(failedHistory.instanceIds);
  for (const entry of rejected) {
    failedDrivers.add(entry.driver);
    failedInstances.add(entry.instanceId);
  }
  for (const failedIdentity of failedHistory.identities) {
    for (const provider of providersHostingIdentity(providers, failedIdentity)) {
      failedDrivers.add(provider.driver);
      failedInstances.add(provider.instanceId);
    }
  }

  return rankAfterFailure(
    alive,
    { ...failedHistory, drivers: failedDrivers, instanceIds: failedInstances },
    undefined,
  );
}

export function selectStewardRelay(input: SelectStewardRelayInput): AgentModel | undefined {
  if (input.candidates.length === 0) return undefined;

  const providerById = new Map<string, ServerProvider>(
    input.providers.map((provider) => [provider.instanceId, provider] as const),
  );

  const usable: Array<ResolvedCandidate> = [];
  const seenInstanceKeys = new Set<string>();
  for (const candidate of input.candidates) {
    const resolved = resolveCandidateModel(candidate, providerById, false);
    if (!resolved.ok) continue;
    if (seenInstanceKeys.has(resolved.value.instanceKey)) continue;
    seenInstanceKeys.add(resolved.value.instanceKey);
    usable.push(resolved.value);
  }
  if (usable.length === 0) return undefined;

  const failedHistory = parseHistory(input.failed, input.providers, providerById, "failure");
  const alive: Array<ResolvedCandidate> = [];
  const rejected: Array<ResolvedCandidate> = [];
  for (const entry of usable) {
    const isFailed =
      failedHistory.identities.has(entry.identity) ||
      failedHistory.instanceKeys.has(entry.instanceKey) ||
      failedHistory.instanceKeys.has(instanceKeyOf(entry.instanceId, entry.identity));
    if (isFailed) {
      rejected.push(entry);
    } else {
      alive.push(entry);
    }
  }
  if (alive.length === 0) return undefined;

  const ranked = rankRelayAfterFailure(alive, rejected, failedHistory, input.providers);
  const writerHistory = parseHistory(input.writers, input.providers, providerById, "writer");
  const writerIdentities = writerHistory.softIdentities;

  if (input.audit) {
    // Auto-relay never degrades to same-source audit, even in fast mode.
    if (writerHistory.hasUnconfirmed) return undefined;
    return ranked.find((entry) => !writerIdentities.has(entry.identity))?.model;
  }

  if (!input.fast && !writerHistory.hasUnconfirmed) {
    const remainingNonWriterIdentities = new Set(
      alive.filter((entry) => !writerIdentities.has(entry.identity)).map((entry) => entry.identity),
    );
    const preserving = ranked.find((entry) =>
      writerIdentities.has(entry.identity)
        ? remainingNonWriterIdentities.size >= 1
        : remainingNonWriterIdentities.size >= 2,
    );
    if (preserving !== undefined) return preserving.model;
  }

  return ranked[0]!.model;
}
