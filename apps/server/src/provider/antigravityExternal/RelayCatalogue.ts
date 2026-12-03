// @effect-diagnostics nodeBuiltinImport:off -- Derive catalogue identities from routing configuration, never credentials.
import * as NodeCrypto from "node:crypto";
import type { RelayConfig, RelayRole, RelayTarget } from "./RelayConfig.ts";
import { items, record } from "./RelayPolicy.ts";

const roles = ["planner", "executor"] as const;
const preferredThinkingSuffixes = ["high", "medium", "xhigh", "low", "max"] as const;

export const ANTIGRAVITY_RELAY_MODEL_PREFIX = "t3-agy-relay-";
export const ANTIGRAVITY_RELAY_PLANNER_MODEL_ID = "t3-agy-relay-planner";
export const ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID = "t3-agy-relay-executor";
const LEGACY_RELAY_MODEL_PATTERN = /^t3-agy-relay-[0-9a-f]{20}-(planner|executor)$/;

export function isAntigravityRelayModel(model: string): boolean {
  return model.startsWith(ANTIGRAVITY_RELAY_MODEL_PREFIX);
}

/** Maps legacy config-hashed relay slugs onto the stable planner/executor model IDs. */
export function canonicalizeAntigravityRelayModel(model: string): string {
  const match = LEGACY_RELAY_MODEL_PATTERN.exec(model);
  if (!match) return model;
  return match[1] === "planner"
    ? ANTIGRAVITY_RELAY_PLANNER_MODEL_ID
    : ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID;
}

export function relayModelDisplayNames(config: RelayConfig): Readonly<Record<RelayRole, string>> {
  return {
    planner: `Orchestrator (${config.planner.model})`,
    executor: `Orchestrator executor (${config.executor.model})`,
  };
}

/** Stable upstream identity for tool-trace ledger ownership (excludes credentials). */
export function relayTargetFingerprint(role: RelayRole, target: RelayTarget): string {
  const key =
    target.source === "external"
      ? [role, target.source, target.baseUrl, target.model, target.wireApi]
      : target.source === "provider"
        ? [role, target.source, target.instanceId, target.model]
        : [role, target.source, target.model];
  return NodeCrypto.createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 20);
}

type CatalogueRejection = {
  readonly ok: false;
  readonly status: number;
  readonly message: string;
};

type CatalogueEntryResult =
  | { readonly ok: true; readonly maxTokens: unknown; readonly maxOutputTokens: unknown }
  | CatalogueRejection;

function orderedCatalogueModelIds(upstream: Record<string, unknown>): ReadonlyArray<string> {
  const ordered: string[] = [];
  for (const sort of items(upstream.agentModelSorts)) {
    for (const group of items(record(sort)?.groups)) {
      for (const modelId of items(record(group)?.modelIds)) {
        if (typeof modelId === "string") ordered.push(modelId);
      }
    }
  }
  return ordered;
}

export function resolveOfficialModelId(
  requested: string,
  upstream: Record<string, unknown>,
  officialModels: Record<string, unknown>,
): string | undefined {
  if (Object.hasOwn(officialModels, requested)) return requested;
  const grouped = record(record(upstream.groupedModels)?.[requested]);
  const candidates: string[] = [];
  if (grouped) {
    for (const level of items(grouped.supportedThinkingLevels)) {
      const suffix = record(level)?.thinkingSuffix;
      if (typeof suffix !== "string" || !suffix) continue;
      const candidate = `${requested}-${suffix}`;
      if (Object.hasOwn(officialModels, candidate) && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
  } else {
    for (const suffix of preferredThinkingSuffixes) {
      const candidate = `${requested}-${suffix}`;
      if (Object.hasOwn(officialModels, candidate)) candidates.push(candidate);
    }
  }
  if (candidates.length === 0) return undefined;
  if (
    typeof upstream.defaultAgentModelId === "string" &&
    candidates.includes(upstream.defaultAgentModelId)
  ) {
    return upstream.defaultAgentModelId;
  }
  for (const suffix of ["high", "medium"] as const) {
    const preferred = `${requested}-${suffix}`;
    if (candidates.includes(preferred)) return preferred;
  }
  const firstSorted = orderedCatalogueModelIds(upstream).find((modelId) =>
    candidates.includes(modelId),
  );
  return firstSorted ?? candidates[0];
}

export function makeRelayCatalogue(config: RelayConfig) {
  const ids = {
    planner: ANTIGRAVITY_RELAY_PLANNER_MODEL_ID,
    executor: ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
  };
  const displayNames = relayModelDisplayNames(config);
  const owners: Readonly<Record<RelayRole, string>> = {
    planner: relayTargetFingerprint("planner", config.planner),
    executor: relayTargetFingerprint("executor", config.executor),
  };
  let slots: Record<RelayRole, string> | undefined;
  let ready = false;
  let officialSlots = new Set<string>();
  let resolvedOfficialModels: Partial<Record<RelayRole, string>> = {};
  const markers = roles.flatMap((role) => {
    const target = config[role];
    if (target.source !== "external") return [];
    const url = new URL(target.baseUrl);
    return [
      url.origin,
      ...(url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
        ? []
        : [url.hostname]),
    ];
  });

  const catalogueEntry = (
    role: RelayRole,
    target: RelayTarget,
    upstream: Record<string, unknown>,
    officialModels: Record<string, unknown>,
    resolved: Partial<Record<RelayRole, string>>,
  ): CatalogueEntryResult => {
    if (target.source === "external" || target.source === "provider") {
      return { ok: true, maxTokens: 128000, maxOutputTokens: 16000 };
    }
    const resolvedId = resolveOfficialModelId(target.model, upstream, officialModels);
    if (!resolvedId) {
      return {
        ok: false,
        status: 400,
        message: "The Google model is not in this account's catalogue.",
      };
    }
    const model = record(officialModels[resolvedId]);
    // Nested Orchestrator presets could select another model that was not configured here.
    if (!model || record(record(model.modelExperiments)?.experiments)?.["plan-execute-config"]) {
      return {
        ok: false,
        status: 400,
        message: "Choose a standalone Google model for the relay role.",
      };
    }
    resolved[role] = resolvedId;
    return {
      ok: true,
      maxTokens: model.maxTokens ?? 128000,
      maxOutputTokens: model.maxOutputTokens ?? 16000,
    };
  };

  return {
    ids,
    owner: (role: RelayRole) => owners[role],
    forbidden: () => [...markers, ...(slots === undefined ? [] : Object.values(slots))],
    officialSlots: () => officialSlots,
    route: (id: unknown) => {
      if (!ready || typeof id !== "string") return undefined;
      const canonical = canonicalizeAntigravityRelayModel(id);
      return roles.find((role) => canonical === ids[role]);
    },
    upstreamModel: (role: RelayRole) => (ready ? resolvedOfficialModels[role] : undefined),
    inject(value: unknown) {
      ready = false;
      const upstream = record(value);
      const officialModels = record(upstream?.models);
      if (!upstream || !officialModels) {
        return {
          ok: false,
          status: 502,
          message: "Invalid Google model catalogue.",
        } satisfies CatalogueRejection;
      }
      const taken = new Set(Object.values(officialModels).map((item) => record(item)?.model));
      officialSlots = new Set(
        [...taken].flatMap((model) => (typeof model === "string" ? [model.toLowerCase()] : [])),
      );
      if (!slots) {
        const available = Array.from(
          { length: 451 },
          (_, i) => `MODEL_PLACEHOLDER_M${1200 + i}`,
        ).filter((slot) => !taken.has(slot));
        const [planner, executor] = available;
        if (!planner || !executor) {
          return {
            ok: false,
            status: 502,
            message: "No compatible model slots remain.",
          } satisfies CatalogueRejection;
        }
        slots = { planner, executor };
      } else if (Object.values(slots).some((slot) => taken.has(slot))) {
        return {
          ok: false,
          status: 503,
          message: "The account model catalogue changed. Restart the relay instance.",
        } satisfies CatalogueRejection;
      }
      const nextResolved: Partial<Record<RelayRole, string>> = {};
      const entries: Array<[string, Record<string, unknown>]> = [];
      for (const role of roles) {
        const target = config[role];
        const entry = catalogueEntry(role, target, upstream, officialModels, nextResolved);
        if (!entry.ok) return entry;
        entries.push([
          ids[role],
          {
            maxTokens: entry.maxTokens,
            maxOutputTokens: entry.maxOutputTokens,
            displayName: displayNames[role],
            model: slots[role],
            apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
            modelProvider: "MODEL_PROVIDER_GOOGLE",
            recommended: true,
            quotaInfo: { remainingFraction: 1 },
            ...(role === "planner"
              ? {
                  modelExperiments: {
                    experiments: {
                      "plan-execute-config": {
                        stringValue: JSON.stringify({ executionModel: slots.executor }),
                      },
                    },
                  },
                }
              : {}),
          },
        ]);
      }
      resolvedOfficialModels = nextResolved;
      ready = true;
      return {
        ok: true as const,
        catalogue: {
          defaultAgentModelId: ids.planner,
          models: Object.fromEntries(entries),
          agentModelSorts: [
            { displayName: "Recommended", groups: [{ modelIds: [ids.planner, ids.executor] }] },
          ],
        },
      };
    },
  };
}
