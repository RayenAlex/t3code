import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStoreEntry, WorkflowStoreSetResult } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  createLocalFallbackWorkflowStoreClient,
  type PrdWorkflowStoreClient,
} from "../roles/roleLibraryStore";
import {
  CHIEF_STEWARD_TEAM_CONFIG_KEY,
  decodeStewardTeamConfigOption,
  type StewardPromptProfile,
  type StewardReviewerSeat,
  type StewardTeamConfig,
  type StewardTier,
} from "./stewardSchemas";
import {
  getActiveReviewersForTier,
  isAuditorIndependent,
  normalizeModelIdentity,
  toModelKey,
} from "./stewardSteps";

export const STEWARD_REVIEWER_MIN = 2;
export const STEWARD_REVIEWER_MAX = 4;

export function createDefaultStewardTeamConfig(): StewardTeamConfig {
  return {
    version: 1,
    reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
  };
}

export type TeamConfigValidationError =
  | "invalid_reviewer_count"
  | "duplicate_reviewer_id"
  | "empty_reviewer_id"
  | "auditor_matches_coder";

export type TeamConfigValidationWarning =
  | "auditor_matches_coder"
  | "auditor_and_coder_both_default"
  | "reviewers_same_model";

export interface TeamConfigValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<TeamConfigValidationError>;
  readonly warnings: ReadonlyArray<TeamConfigValidationWarning>;
}

export function validateTeamConfig(
  config: StewardTeamConfig,
  activeTier: StewardTier = "large",
): TeamConfigValidationResult {
  const errors: Array<TeamConfigValidationError> = [];
  const warnings: Array<TeamConfigValidationWarning> = [];

  if (
    config.reviewers.length < STEWARD_REVIEWER_MIN ||
    config.reviewers.length > STEWARD_REVIEWER_MAX
  ) {
    errors.push("invalid_reviewer_count");
  }

  const seenIds = new Set<string>();
  for (const reviewer of config.reviewers) {
    const id = reviewer.id.trim();
    if (id === "") {
      errors.push("empty_reviewer_id");
      continue;
    }
    if (seenIds.has(id)) {
      errors.push("duplicate_reviewer_id");
    } else {
      seenIds.add(id);
    }
  }

  if (config.coder === undefined && config.auditor === undefined) {
    warnings.push("auditor_and_coder_both_default");
  } else {
    const writerKeys = config.coder !== undefined ? [toModelKey(config.coder)] : ["__default__"];
    const check = isAuditorIndependent(config.auditor, writerKeys);
    if (!check.independent) {
      warnings.push("auditor_matches_coder");
    }
  }

  const activeReviewers = getActiveReviewersForTier(config.reviewers, activeTier);
  if (activeReviewers.length >= 2) {
    const seenReviewerModels = new Set<string>();
    for (const seat of activeReviewers) {
      if (seat.model === undefined || seat.model.model.trim() === "") continue;
      const identity = normalizeModelIdentity(seat.model);
      if (seenReviewerModels.has(identity)) {
        warnings.push("reviewers_same_model");
        break;
      }
      seenReviewerModels.add(identity);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

function normalizeReviewersPool(
  reviewers: ReadonlyArray<StewardReviewerSeat>,
): ReadonlyArray<StewardReviewerSeat> | null {
  if (reviewers.length < STEWARD_REVIEWER_MIN || reviewers.length > STEWARD_REVIEWER_MAX) {
    return null;
  }
  const seen = new Set<string>();
  const normalized: Array<StewardReviewerSeat> = [];
  for (let i = 0; i < reviewers.length; i++) {
    const seat = reviewers[i]!;
    const rawId = seat.id.trim() || `arch-${String.fromCharCode(97 + i)}`;
    const id = seen.has(rawId) ? `${rawId}-${i + 1}` : rawId;
    seen.add(id);
    normalized.push({
      id,
      ...(seat.label && seat.label.trim() !== "" ? { label: seat.label.trim() } : {}),
      ...(seat.model ? { model: seat.model } : {}),
    });
  }
  return normalized;
}

function isStewardPromptProfileValue(value: unknown): value is StewardPromptProfile {
  return (
    value === "auto" ||
    value === "frontier" ||
    value === "domestic-exploratory" ||
    value === "domestic-checklist" ||
    value === "off"
  );
}

function normalizeSeatPromptProfiles(
  profiles: Readonly<Record<string, StewardPromptProfile>> | undefined,
  reviewers: ReadonlyArray<StewardReviewerSeat>,
): Readonly<Record<string, StewardPromptProfile>> | undefined {
  if (profiles === undefined) return undefined;
  const validSeatIds = new Set<string>([
    "steward",
    "coder",
    "auditor",
    ...reviewers.map((seat) => seat.id),
  ]);
  const cleaned: Record<string, StewardPromptProfile> = {};
  for (const [rawSeatId, profile] of Object.entries(profiles)) {
    const seatId = rawSeatId.trim();
    if (seatId === "" || !validSeatIds.has(seatId)) continue;
    if (!isStewardPromptProfileValue(profile)) continue;
    cleaned[seatId] = profile;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function parseTeamConfigWithFallback(raw: unknown): {
  readonly config: StewardTeamConfig;
  readonly usedFallback: boolean;
} {
  if (raw === null || raw === undefined) {
    return { config: createDefaultStewardTeamConfig(), usedFallback: true };
  }
  const decoded = decodeStewardTeamConfigOption(raw);
  if (Option.isNone(decoded)) {
    return { config: createDefaultStewardTeamConfig(), usedFallback: true };
  }
  const candidate = decoded.value;
  const normalizedReviewers = normalizeReviewersPool(candidate.reviewers);
  if (normalizedReviewers === null) {
    return { config: createDefaultStewardTeamConfig(), usedFallback: true };
  }
  const cleanedProfiles = normalizeSeatPromptProfiles(
    candidate.seatPromptProfiles,
    normalizedReviewers,
  );
  const promptInjectScope =
    candidate.promptInjectScope === "build_audit" || candidate.promptInjectScope === "all"
      ? candidate.promptInjectScope
      : undefined;
  return {
    config: {
      version: 1,
      ...(candidate.steward ? { steward: candidate.steward } : {}),
      ...(candidate.coder ? { coder: candidate.coder } : {}),
      ...(candidate.auditor ? { auditor: candidate.auditor } : {}),
      reviewers: normalizedReviewers,
      ...(cleanedProfiles !== undefined ? { seatPromptProfiles: cleanedProfiles } : {}),
      ...(promptInjectScope !== undefined ? { promptInjectScope } : {}),
    },
    usedFallback: false,
  };
}

const defaultFallbackClients = new Map<string, PrdWorkflowStoreClient>();

function getDefaultStewardStoreClient(environmentId: EnvironmentId | null): PrdWorkflowStoreClient {
  const key = environmentId ?? "__local__";
  let client = defaultFallbackClients.get(key);
  if (client === undefined) {
    client = createLocalFallbackWorkflowStoreClient();
    defaultFallbackClients.set(key, client);
  }
  return client;
}

const stewardStoreClientsById = new Map<string, PrdWorkflowStoreClient>();
const stewardStoreClientIds = new WeakMap<PrdWorkflowStoreClient, string>();
let nextStewardStoreClientId = 1;

function getTeamConfigCacheKey(
  client: PrdWorkflowStoreClient,
  environmentId: EnvironmentId | null,
): string {
  let clientId = stewardStoreClientIds.get(client);
  if (clientId === undefined) {
    clientId = `steward-store-${nextStewardStoreClientId++}`;
    stewardStoreClientIds.set(client, clientId);
    stewardStoreClientsById.set(clientId, client);
  }
  return `${clientId}\0${environmentId ?? "__local__"}`;
}

const teamConfigEntryAtomFamily = Atom.family((cacheKey: string) => {
  const sep = cacheKey.indexOf("\0");
  const clientId = sep >= 0 ? cacheKey.slice(0, sep) : cacheKey;
  const client = stewardStoreClientsById.get(clientId);
  return Atom.make(
    Effect.tryPromise({
      try: async () => {
        if (!client) return null as WorkflowStoreEntry | null;
        const result = await client.list({ prefix: CHIEF_STEWARD_TEAM_CONFIG_KEY });
        return result.entries.find((entry) => entry.key === CHIEF_STEWARD_TEAM_CONFIG_KEY) ?? null;
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`chief-steward:team-config:${cacheKey}`));
});

export type SaveStewardTeamConfigOutcome =
  | { readonly ok: true; readonly result: WorkflowStoreSetResult & { readonly status: "updated" } }
  | {
      readonly ok: false;
      readonly kind: "conflict";
      readonly currentEtag: string | null;
      readonly currentConfig: StewardTeamConfig;
    }
  | {
      readonly ok: false;
      readonly kind: "validation";
      readonly errors: ReadonlyArray<TeamConfigValidationError>;
    }
  | { readonly ok: false; readonly kind: "error"; readonly message: string };

export async function saveStewardTeamConfigWithCas(
  client: PrdWorkflowStoreClient,
  config: StewardTeamConfig,
  expectedEtag: string | null,
): Promise<SaveStewardTeamConfigOutcome> {
  const validation = validateTeamConfig(config);
  if (!validation.ok) {
    return {
      ok: false,
      kind: "validation",
      errors: validation.errors,
    };
  }
  try {
    const response = await client.set({
      key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
      value: config as unknown as Schema.Json,
      expectedEtag,
    });
    if (response.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        currentEtag: response.currentEtag,
        currentConfig: parseTeamConfigWithFallback(response.currentValue).config,
      };
    }
    return { ok: true, result: response };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function useStewardTeamConfig(
  environmentId: EnvironmentId | null,
  providedAdapter?: PrdWorkflowStoreClient,
) {
  const adapter = providedAdapter ?? getDefaultStewardStoreClient(environmentId);
  const cacheKey = getTeamConfigCacheKey(adapter, environmentId);
  const atom = teamConfigEntryAtomFamily(cacheKey);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const entry = AsyncResult.getOrElse(result, () => null as WorkflowStoreEntry | null);
  const parsed = parseTeamConfigWithFallback(entry?.value ?? null);

  return {
    adapter,
    isUsingLocalFallback: providedAdapter === undefined,
    isPending: AsyncResult.isWaiting(result),
    loadError: AsyncResult.isFailure(result) ? String(result.cause) : null,
    config: parsed.config,
    etag: entry?.etag ?? null,
    usedFallback: parsed.usedFallback,
    refresh,
  };
}
