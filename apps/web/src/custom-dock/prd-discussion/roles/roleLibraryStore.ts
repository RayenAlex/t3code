import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowStoreDeleteInput,
  WorkflowStoreDeleteResult,
  WorkflowStoreEntry,
  WorkflowStoreListInput,
  WorkflowStoreListResult,
  WorkflowStoreSetInput,
  WorkflowStoreSetResult,
} from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource as m, msg, useMessages, type Msg } from "gt-react";

import type { MessageResolver } from "../../../i18n/messages";
import { MASCOT_AVATAR_IDS, resolveMascotAvatarId } from "../avatars/MascotAvatar";
import { ModelSpec, type SeatConfig } from "../schemas";
import { BUILT_IN_ROLES, type BuiltInRoleId } from "./builtInRoles";

const PRD_STORE_PREFIX = "prd-discussion/";
const CHIEF_STEWARD_STORE_PREFIX = "chief-steward/";
const ALLOWED_LOCAL_FALLBACK_STORE_PREFIXES = [
  PRD_STORE_PREFIX,
  CHIEF_STEWARD_STORE_PREFIX,
] as const;
const PRD_ROLE_STORE_PREFIX = "prd-discussion/roles/";
const PRD_PRESET_STORE_PREFIX = "prd-discussion/presets/";

function hasAllowedFallbackStorePrefix(key: string): boolean {
  const matchedPrefix = ALLOWED_LOCAL_FALLBACK_STORE_PREFIXES.find((prefix) =>
    key.startsWith(prefix),
  );
  return matchedPrefix !== undefined && key.slice(matchedPrefix.length).trim() !== "";
}

export interface PrdWorkflowStoreClient {
  readonly list: (input: WorkflowStoreListInput) => Promise<WorkflowStoreListResult>;
  readonly set: (input: WorkflowStoreSetInput) => Promise<WorkflowStoreSetResult>;
  readonly delete: (input: WorkflowStoreDeleteInput) => Promise<WorkflowStoreDeleteResult>;
}

const StoredRoleSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  duty: Schema.String,
  avatarId: Schema.String,
  color: Schema.String,
  readOnly: Schema.Boolean,
  isModerator: Schema.optional(Schema.Boolean),
  defaultModel: Schema.optional(ModelSpec),
  builtIn: Schema.optional(Schema.Boolean),
});
export type StoredRole = typeof StoredRoleSchema.Type;

const StoredPresetSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  seatRoles: Schema.Array(Schema.String),
  moderatorRole: Schema.String,
  maxRounds: Schema.Number,
  maxExtraRounds: Schema.Number,
  convergeAt: Schema.Number,
  charBudget: Schema.Number,
  crossDomain: Schema.Boolean,
  rootCause: Schema.Boolean,
  skipDesign: Schema.Boolean,
  seatModels: Schema.optional(Schema.Record(Schema.String, ModelSpec)),
  moderatorModel: Schema.optional(ModelSpec),
  builtIn: Schema.optional(Schema.Boolean),
});
export type StoredPreset = typeof StoredPresetSchema.Type;

const RoleLibraryExportBundleSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  exportedAt: Schema.String,
  roles: Schema.Array(StoredRoleSchema),
  presets: Schema.Array(StoredPresetSchema),
});
export type RoleLibraryExportBundle = typeof RoleLibraryExportBundleSchema.Type;

const decodeStoredRoleOption = Schema.decodeUnknownOption(StoredRoleSchema);
const decodeStoredPresetOption = Schema.decodeUnknownOption(StoredPresetSchema);
const decodeExportBundleOption = Schema.decodeUnknownOption(RoleLibraryExportBundleSchema);

export interface RoleLibraryEntry {
  readonly key: string;
  readonly role: StoredRole;
  readonly etag: string | null;
  readonly source: "store" | "builtin";
}

export interface PresetLibraryEntry {
  readonly key: string;
  readonly preset: StoredPreset;
  readonly etag: string | null;
  readonly source: "store" | "builtin";
}

export interface StoreCasConflict {
  readonly operation: "set" | "delete";
  readonly key: string;
  readonly itemKind: "role" | "preset";
  readonly itemLabel: string;
  readonly attemptedValue: Schema.Json | null;
  readonly expectedEtag: string | null;
  readonly currentEtag: string | null;
  readonly currentValue: Schema.Json | null;
}

type StoreMutationOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly kind: "conflict"; readonly conflict: StoreCasConflict }
  | { readonly ok: false; readonly kind: "error"; readonly message: string };

export type ImportValidationErrorCode =
  | "invalid_json"
  | "schema_mismatch"
  | "invalid_role_id"
  | "empty_role_label"
  | "invalid_preset_id"
  | "empty_preset_name"
  | "invalid_preset_seats"
  | "invalid_preset_bounds";

type ParsedRoleLibraryImport =
  | { readonly ok: true; readonly bundle: RoleLibraryExportBundle }
  | { readonly ok: false; readonly errorCode: ImportValidationErrorCode; readonly detail?: string };

const BUILT_IN_ROLE_COPY: Readonly<
  Record<BuiltInRoleId, { readonly label: Msg | string; readonly duty: Msg | string }>
> = {
  pm: {
    label: msg("Product Manager"),
    duty: msg(
      "Align on underlying user needs, prioritize scope, and define concrete acceptance criteria.",
    ),
  },
  editor: {
    label: msg("Chief Editor (Moderator)"),
    duty: msg(
      "Extract numbered issues and merge positions verbatim without taking sides or overriding user verdicts.",
    ),
  },
  frontend: {
    label: msg("Frontend Designer"),
    duty: msg(
      "Design interaction hierarchy, prototypes, UI primitives, and light/dark theme consistency.",
    ),
  },
  backend: {
    label: msg("Backend Architect"),
    duty: msg(
      "Protect data schemas, EventSink projections, WebSocket contracts, and performance budgets.",
    ),
  },
  reviewer: {
    label: msg("Reviewer"),
    duty: msg(
      "Probe failure modes, edge cases, and hidden costs, frequently serving as Devil's Advocate.",
    ),
  },
  ideator: {
    label: msg("Ideator"),
    duty: msg(
      "Challenge framing assumptions with alternative architectures and cross-domain analogies.",
    ),
  },
  copywriter: {
    label: msg("Copywriter"),
    duty: msg("Refine product terminology, error guidance, microcopy, and multi-language clarity."),
  },
  researcher: {
    label: msg("Researcher"),
    duty: msg(
      "Inspect codebase anchors, prior threads, and external context to build a neutral discovery brief.",
    ),
  },
  auditor: {
    label: msg("Auditor"),
    duty: msg(
      "Verify facts, numbers, source line anchors, and testable assertions, flagging unverified claims.",
    ),
  },
};

interface BuiltInPresetSpec {
  readonly id: string;
  readonly name: Msg | string;
  readonly description: Msg | string;
  readonly seatRoles: ReadonlyArray<BuiltInRoleId>;
  readonly moderatorRole: BuiltInRoleId;
  readonly maxRounds: number;
  readonly maxExtraRounds: number;
  readonly convergeAt: number;
  readonly charBudget: number;
  readonly crossDomain: boolean;
  readonly rootCause: boolean;
  readonly skipDesign: boolean;
}

const BUILT_IN_PRESET_SPECS: ReadonlyArray<BuiltInPresetSpec> = [
  {
    id: "standard",
    name: msg("Standard 3-Seat Debate"),
    description: msg("Reviewer + Ideator + Auditor moderated by Chief Editor."),
    seatRoles: ["reviewer", "ideator", "auditor"],
    moderatorRole: "editor",
    maxRounds: 3,
    maxExtraRounds: 2,
    convergeAt: 1,
    charBudget: 240_000,
    crossDomain: true,
    rootCause: true,
    skipDesign: false,
  },
  {
    id: "quick-review",
    name: msg("Quick 2-Seat Review"),
    description: msg("Fast 2-round critique focused on risk verification without design stage."),
    seatRoles: ["reviewer", "auditor"],
    moderatorRole: "editor",
    maxRounds: 2,
    maxExtraRounds: 1,
    convergeAt: 1,
    charBudget: 160_000,
    crossDomain: false,
    rootCause: true,
    skipDesign: true,
  },
  {
    id: "deep-architecture",
    name: msg("Deep 5-Seat Architecture"),
    description: msg("Full product, frontend, backend, critique, and audit council."),
    seatRoles: ["pm", "frontend", "backend", "reviewer", "auditor"],
    moderatorRole: "editor",
    maxRounds: 5,
    maxExtraRounds: 2,
    convergeAt: 0,
    charBudget: 400_000,
    crossDomain: true,
    rootCause: true,
    skipDesign: false,
  },
];

function roleStoreKey(roleId: string): string {
  return `${PRD_ROLE_STORE_PREFIX}${roleId}`;
}

function presetStoreKey(presetId: string): string {
  return `${PRD_PRESET_STORE_PREFIX}${presetId}`;
}

function buildDefaultBuiltInRoles(resolve: MessageResolver = m): ReadonlyArray<StoredRole> {
  return BUILT_IN_ROLES.map((def) => {
    const copy = BUILT_IN_ROLE_COPY[def.id];
    return {
      id: def.id,
      label: resolve(copy.label),
      duty: resolve(copy.duty),
      avatarId: def.avatarId,
      color: def.color,
      readOnly: def.readOnly,
      ...(def.isModerator ? { isModerator: true } : {}),
      builtIn: true,
    };
  });
}

function buildDefaultBuiltInPresets(resolve: MessageResolver = m): ReadonlyArray<StoredPreset> {
  return BUILT_IN_PRESET_SPECS.map((spec) => ({
    id: spec.id,
    name: resolve(spec.name),
    description: resolve(spec.description),
    seatRoles: [...spec.seatRoles],
    moderatorRole: spec.moderatorRole,
    maxRounds: spec.maxRounds,
    maxExtraRounds: spec.maxExtraRounds,
    convergeAt: spec.convergeAt,
    charBudget: spec.charBudget,
    crossDomain: spec.crossDomain,
    rootCause: spec.rootCause,
    skipDesign: spec.skipDesign,
    builtIn: true,
  }));
}

function generateEtag(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `etag-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createLocalFallbackWorkflowStoreClient(
  initialEntries: ReadonlyArray<WorkflowStoreEntry> = [],
): PrdWorkflowStoreClient {
  const entries = new Map<string, WorkflowStoreEntry>(
    initialEntries.map((entry) => [entry.key, entry]),
  );

  return {
    list: async (input) => {
      const matched = [...entries.values()]
        .filter((entry) => entry.key.startsWith(input.prefix))
        .toSorted((left, right) => (left.key === right.key ? 0 : left.key < right.key ? -1 : 1));
      return { entries: matched };
    },
    set: async (input) => {
      if (!hasAllowedFallbackStorePrefix(input.key)) {
        throw new Error(`Invalid store key prefix: ${input.key}`);
      }
      const existing = entries.get(input.key);
      const currentEtag = existing?.etag ?? null;
      const currentValue = existing?.value ?? null;
      if (input.expectedEtag !== currentEtag) {
        return {
          status: "conflict",
          key: input.key,
          currentEtag,
          currentValue,
        };
      }
      const nextEtag = generateEtag();
      entries.set(input.key, {
        key: input.key,
        value: input.value,
        etag: nextEtag,
      });
      return {
        status: "updated",
        key: input.key,
        value: input.value,
        etag: nextEtag,
      };
    },
    delete: async (input) => {
      if (!hasAllowedFallbackStorePrefix(input.key)) {
        throw new Error(`Invalid store key prefix: ${input.key}`);
      }
      const existing = entries.get(input.key);
      const currentEtag = existing?.etag ?? null;
      const currentValue = existing?.value ?? null;
      if (existing === undefined || input.expectedEtag !== currentEtag) {
        return {
          status: "conflict",
          key: input.key,
          currentEtag,
          currentValue,
        };
      }
      entries.delete(input.key);
      return {
        status: "deleted",
        key: input.key,
      };
    },
  };
}

const defaultFallbackClients = new Map<string, PrdWorkflowStoreClient>();

function getDefaultRoleLibraryStoreClient(
  environmentId: EnvironmentId | null,
): PrdWorkflowStoreClient {
  const key = environmentId ?? "__local__";
  let client = defaultFallbackClients.get(key);
  if (client === undefined) {
    client = createLocalFallbackWorkflowStoreClient();
    defaultFallbackClients.set(key, client);
  }
  return client;
}

const storeClientsById = new Map<string, PrdWorkflowStoreClient>();
const storeClientIds = new WeakMap<PrdWorkflowStoreClient, string>();
let nextStoreClientId = 1;

function getRoleLibraryCacheKey(
  client: PrdWorkflowStoreClient,
  environmentId: EnvironmentId | null,
): string {
  let clientId = storeClientIds.get(client);
  if (clientId === undefined) {
    clientId = `store-${nextStoreClientId++}`;
    storeClientIds.set(client, clientId);
    storeClientsById.set(clientId, client);
  }
  return `${clientId}\0${environmentId ?? "__local__"}`;
}

const roleLibraryEntriesAtomFamily = Atom.family((cacheKey: string) => {
  const separator = cacheKey.indexOf("\0");
  const clientId = separator >= 0 ? cacheKey.slice(0, separator) : cacheKey;
  const client = storeClientsById.get(clientId);
  return Atom.make(
    Effect.tryPromise({
      try: async () => {
        if (!client) return [] as ReadonlyArray<WorkflowStoreEntry>;
        const result = await client.list({ prefix: PRD_STORE_PREFIX });
        return result.entries;
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`prd-discussion:role-library:${cacheKey}`));
});

function mergeRolesWithBuiltIns(
  entries: ReadonlyArray<WorkflowStoreEntry>,
  resolve: MessageResolver,
): ReadonlyArray<RoleLibraryEntry> {
  const storedById = new Map<string, { readonly role: StoredRole; readonly etag: string | null }>();
  for (const entry of entries) {
    if (!entry.key.startsWith(PRD_ROLE_STORE_PREFIX)) continue;
    const decoded = decodeStoredRoleOption(entry.value);
    if (Option.isNone(decoded)) continue;
    const roleId = decoded.value.id.trim();
    if (!roleId) continue;
    storedById.set(roleId, { role: decoded.value, etag: entry.etag });
  }

  const builtIns = buildDefaultBuiltInRoles(resolve);
  const merged: Array<RoleLibraryEntry> = [];
  const seenIds = new Set<string>();

  for (const builtIn of builtIns) {
    seenIds.add(builtIn.id);
    const stored = storedById.get(builtIn.id);
    if (stored !== undefined) {
      merged.push({
        key: roleStoreKey(builtIn.id),
        role: { ...stored.role, builtIn: true },
        etag: stored.etag,
        source: "store",
      });
    } else {
      merged.push({
        key: roleStoreKey(builtIn.id),
        role: builtIn,
        etag: null,
        source: "builtin",
      });
    }
  }

  for (const [roleId, stored] of storedById.entries()) {
    if (seenIds.has(roleId)) continue;
    merged.push({
      key: roleStoreKey(roleId),
      role: stored.role,
      etag: stored.etag,
      source: "store",
    });
  }

  return merged;
}

function mergePresetsWithBuiltIns(
  entries: ReadonlyArray<WorkflowStoreEntry>,
  resolve: MessageResolver,
): ReadonlyArray<PresetLibraryEntry> {
  const storedById = new Map<
    string,
    { readonly preset: StoredPreset; readonly etag: string | null }
  >();
  for (const entry of entries) {
    if (!entry.key.startsWith(PRD_PRESET_STORE_PREFIX)) continue;
    const decoded = decodeStoredPresetOption(entry.value);
    if (Option.isNone(decoded)) continue;
    const presetId = decoded.value.id.trim();
    if (!presetId) continue;
    storedById.set(presetId, { preset: decoded.value, etag: entry.etag });
  }

  const builtIns = buildDefaultBuiltInPresets(resolve);
  const merged: Array<PresetLibraryEntry> = [];
  const seenIds = new Set<string>();

  for (const builtIn of builtIns) {
    seenIds.add(builtIn.id);
    const stored = storedById.get(builtIn.id);
    if (stored !== undefined) {
      merged.push({
        key: presetStoreKey(builtIn.id),
        preset: { ...stored.preset, builtIn: true },
        etag: stored.etag,
        source: "store",
      });
    } else {
      merged.push({
        key: presetStoreKey(builtIn.id),
        preset: builtIn,
        etag: null,
        source: "builtin",
      });
    }
  }

  for (const [presetId, stored] of storedById.entries()) {
    if (seenIds.has(presetId)) continue;
    merged.push({
      key: presetStoreKey(presetId),
      preset: stored.preset,
      etag: stored.etag,
      source: "store",
    });
  }

  return merged;
}

export function useRoleLibraryStore(
  environmentId: EnvironmentId | null,
  providedAdapter?: PrdWorkflowStoreClient,
) {
  const resolve = useMessages();
  const adapter = providedAdapter ?? getDefaultRoleLibraryStoreClient(environmentId);
  const cacheKey = getRoleLibraryCacheKey(adapter, environmentId);
  const atom = roleLibraryEntriesAtomFamily(cacheKey);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const rawEntries = AsyncResult.getOrElse(result, () => [] as ReadonlyArray<WorkflowStoreEntry>);
  const isPending = AsyncResult.isWaiting(result);
  const loadError = AsyncResult.isFailure(result) ? String(result.cause) : null;

  return {
    adapter,
    isUsingLocalFallback: providedAdapter === undefined,
    isPending,
    loadError,
    roles: mergeRolesWithBuiltIns(rawEntries, resolve),
    presets: mergePresetsWithBuiltIns(rawEntries, resolve),
    refresh,
  };
}

function toRoleJson(role: StoredRole): Schema.Json {
  return role as unknown as Schema.Json;
}

function toPresetJson(preset: StoredPreset): Schema.Json {
  return preset as unknown as Schema.Json;
}

function isRecordEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function saveRoleWithCas(
  client: PrdWorkflowStoreClient,
  role: StoredRole,
  expectedEtag: string | null,
): Promise<StoreMutationOutcome<WorkflowStoreSetResult & { readonly status: "updated" }>> {
  const key = roleStoreKey(role.id);
  const value = toRoleJson(role);
  try {
    const response = await client.set({ key, value, expectedEtag });
    if (response.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        conflict: {
          operation: "set",
          key,
          itemKind: "role",
          itemLabel: role.label || role.id,
          attemptedValue: value,
          expectedEtag,
          currentEtag: response.currentEtag,
          currentValue: response.currentValue,
        },
      };
    }
    return { ok: true, data: response };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function deleteRoleWithCas(
  client: PrdWorkflowStoreClient,
  entry: RoleLibraryEntry,
): Promise<StoreMutationOutcome<WorkflowStoreDeleteResult & { readonly status: "deleted" }>> {
  if (entry.etag === null) {
    return {
      ok: false,
      kind: "error",
      message: m(msg("Cannot delete an unsaved built-in role.")),
    };
  }
  try {
    const response = await client.delete({ key: entry.key, expectedEtag: entry.etag });
    if (response.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        conflict: {
          operation: "delete",
          key: entry.key,
          itemKind: "role",
          itemLabel: entry.role.label || entry.role.id,
          attemptedValue: null,
          expectedEtag: entry.etag,
          currentEtag: response.currentEtag,
          currentValue: response.currentValue,
        },
      };
    }
    return { ok: true, data: response };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function savePresetWithCas(
  client: PrdWorkflowStoreClient,
  preset: StoredPreset,
  expectedEtag: string | null,
): Promise<StoreMutationOutcome<WorkflowStoreSetResult & { readonly status: "updated" }>> {
  const key = presetStoreKey(preset.id);
  const value = toPresetJson(preset);
  try {
    const response = await client.set({ key, value, expectedEtag });
    if (response.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        conflict: {
          operation: "set",
          key,
          itemKind: "preset",
          itemLabel: preset.name || preset.id,
          attemptedValue: value,
          expectedEtag,
          currentEtag: response.currentEtag,
          currentValue: response.currentValue,
        },
      };
    }
    return { ok: true, data: response };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function deletePresetWithCas(
  client: PrdWorkflowStoreClient,
  entry: PresetLibraryEntry,
): Promise<StoreMutationOutcome<WorkflowStoreDeleteResult & { readonly status: "deleted" }>> {
  if (entry.etag === null) {
    return {
      ok: false,
      kind: "error",
      message: m(msg("Cannot delete an unsaved built-in preset.")),
    };
  }
  try {
    const response = await client.delete({ key: entry.key, expectedEtag: entry.etag });
    if (response.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        conflict: {
          operation: "delete",
          key: entry.key,
          itemKind: "preset",
          itemLabel: entry.preset.name || entry.preset.id,
          attemptedValue: null,
          expectedEtag: entry.etag,
          currentEtag: response.currentEtag,
          currentValue: response.currentValue,
        },
      };
    }
    return { ok: true, data: response };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function forceResolveCasConflict(
  client: PrdWorkflowStoreClient,
  conflict: StoreCasConflict,
): Promise<StoreMutationOutcome<null>> {
  try {
    if (conflict.operation === "delete") {
      if (conflict.currentEtag === null) {
        return { ok: true, data: null };
      }
      const deleted = await client.delete({
        key: conflict.key,
        expectedEtag: conflict.currentEtag,
      });
      if (deleted.status === "conflict") {
        return {
          ok: false,
          kind: "conflict",
          conflict: {
            ...conflict,
            expectedEtag: conflict.currentEtag,
            currentEtag: deleted.currentEtag,
            currentValue: deleted.currentValue,
          },
        };
      }
      return { ok: true, data: null };
    }

    const updated = await client.set({
      key: conflict.key,
      value: conflict.attemptedValue,
      expectedEtag: conflict.currentEtag,
    });
    if (updated.status === "conflict") {
      return {
        ok: false,
        kind: "conflict",
        conflict: {
          ...conflict,
          expectedEtag: conflict.currentEtag,
          currentEtag: updated.currentEtag,
          currentValue: updated.currentValue,
        },
      };
    }
    return { ok: true, data: null };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function restoreBuiltInDefaultsWithCas(
  client: PrdWorkflowStoreClient,
  currentRoles: ReadonlyArray<RoleLibraryEntry>,
  currentPresets: ReadonlyArray<PresetLibraryEntry>,
  resolve: MessageResolver = m,
): Promise<StoreMutationOutcome<{ readonly restoredCount: number }>> {
  const defaultRoles = buildDefaultBuiltInRoles(resolve);
  const defaultPresets = buildDefaultBuiltInPresets(resolve);
  const currentRoleMap = new Map(currentRoles.map((entry) => [entry.role.id, entry]));
  const currentPresetMap = new Map(currentPresets.map((entry) => [entry.preset.id, entry]));
  let restoredCount = 0;

  for (const builtInRole of defaultRoles) {
    const existing = currentRoleMap.get(builtInRole.id);
    if (existing === undefined || existing.source === "builtin") continue;
    if (isRecordEqual(existing.role, builtInRole)) continue;
    const outcome = await saveRoleWithCas(client, builtInRole, existing.etag);
    if (!outcome.ok) return outcome;
    restoredCount += 1;
  }

  for (const builtInPreset of defaultPresets) {
    const existing = currentPresetMap.get(builtInPreset.id);
    if (existing === undefined || existing.source === "builtin") continue;
    if (isRecordEqual(existing.preset, builtInPreset)) continue;
    const outcome = await savePresetWithCas(client, builtInPreset, existing.etag);
    if (!outcome.ok) return outcome;
    restoredCount += 1;
  }

  return { ok: true, data: { restoredCount } };
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const AVATAR_ID_SET = new Set<string>(MASCOT_AVATAR_IDS);

export function exportRoleLibraryBundleJson(
  roles: ReadonlyArray<RoleLibraryEntry>,
  presets: ReadonlyArray<PresetLibraryEntry>,
): string {
  const bundle: RoleLibraryExportBundle = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    roles: roles.map((entry) => entry.role),
    presets: presets.map((entry) => entry.preset),
  };
  return JSON.stringify(bundle, null, 2);
}

export function parseRoleLibraryImportJson(rawJson: string): ParsedRoleLibraryImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return {
      ok: false,
      errorCode: "invalid_json",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const decoded = decodeExportBundleOption(parsed);
  if (Option.isNone(decoded)) {
    return { ok: false, errorCode: "schema_mismatch" };
  }
  const bundle = decoded.value;
  const normalizedRoles: Array<StoredRole> = [];
  for (const role of bundle.roles) {
    const id = role.id.trim();
    if (!VALID_ID_RE.test(id)) {
      return { ok: false, errorCode: "invalid_role_id", detail: role.id };
    }
    const label = role.label.trim();
    if (!label) {
      return { ok: false, errorCode: "empty_role_label", detail: id };
    }
    normalizedRoles.push({
      ...role,
      id,
      label,
      duty: role.duty.trim(),
      avatarId: AVATAR_ID_SET.has(role.avatarId)
        ? role.avatarId
        : resolveMascotAvatarId(role.avatarId),
      color: role.color.trim() || "#78716c",
    });
  }

  const normalizedPresets: Array<StoredPreset> = [];
  for (const preset of bundle.presets) {
    const id = preset.id.trim();
    if (!VALID_ID_RE.test(id)) {
      return { ok: false, errorCode: "invalid_preset_id", detail: preset.id };
    }
    const name = preset.name.trim();
    if (!name) {
      return { ok: false, errorCode: "empty_preset_name", detail: id };
    }
    if (preset.seatRoles.length < 2 || preset.seatRoles.length > 5) {
      return { ok: false, errorCode: "invalid_preset_seats", detail: id };
    }
    const validBounds =
      Number.isInteger(preset.maxRounds) &&
      preset.maxRounds >= 1 &&
      preset.maxRounds <= 8 &&
      Number.isInteger(preset.maxExtraRounds) &&
      preset.maxExtraRounds >= 0 &&
      preset.maxExtraRounds <= 5 &&
      Number.isInteger(preset.convergeAt) &&
      preset.convergeAt >= 0 &&
      Number.isInteger(preset.charBudget) &&
      preset.charBudget >= 20_000 &&
      preset.charBudget <= 2_000_000;
    if (!validBounds) {
      return { ok: false, errorCode: "invalid_preset_bounds", detail: id };
    }
    normalizedPresets.push({
      ...preset,
      id,
      name,
      description: preset.description.trim(),
    });
  }

  return {
    ok: true,
    bundle: {
      ...bundle,
      roles: normalizedRoles,
      presets: normalizedPresets,
    },
  };
}

export async function importRoleLibraryBundleWithCas(
  client: PrdWorkflowStoreClient,
  bundle: RoleLibraryExportBundle,
  currentRoles: ReadonlyArray<RoleLibraryEntry>,
  currentPresets: ReadonlyArray<PresetLibraryEntry>,
): Promise<StoreMutationOutcome<{ readonly importedCount: number }>> {
  const roleById = new Map(currentRoles.map((entry) => [entry.role.id, entry]));
  const presetById = new Map(currentPresets.map((entry) => [entry.preset.id, entry]));
  let importedCount = 0;

  for (const role of bundle.roles) {
    const existing = roleById.get(role.id);
    const outcome = await saveRoleWithCas(client, role, existing?.etag ?? null);
    if (!outcome.ok) return outcome;
    importedCount += 1;
  }

  for (const preset of bundle.presets) {
    const existing = presetById.get(preset.id);
    const outcome = await savePresetWithCas(client, preset, existing?.etag ?? null);
    if (!outcome.ok) return outcome;
    importedCount += 1;
  }

  return { ok: true, data: { importedCount } };
}

export function roleEntryToSeatConfig(
  entry: RoleLibraryEntry,
  overrideModel?: ModelSpec,
): SeatConfig {
  const model = overrideModel ?? entry.role.defaultModel;
  return {
    role: entry.role.id,
    label: entry.role.label,
    duty: entry.role.duty,
    readOnly: entry.role.readOnly,
    avatarId: entry.role.avatarId,
    ...(model ? { model } : {}),
  };
}

export function formatConflictValuePreview(value: Schema.Json | null): string {
  if (value === null) return "";
  const decodedRole = decodeStoredRoleOption(value);
  if (Option.isSome(decodedRole)) {
    return `${decodedRole.value.label} (${decodedRole.value.id}) - ${decodedRole.value.duty}`;
  }
  const decodedPreset = decodeStoredPresetOption(value);
  if (Option.isSome(decodedPreset)) {
    return `${decodedPreset.value.name} (${decodedPreset.value.seatRoles.join(", ")})`;
  }
  return JSON.stringify(value, null, 2);
}

export function slugifyRoleOrPresetId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || `custom-${Date.now().toString(36)}`;
}
