import { isCompactionCommandMessage } from "@t3tools/contracts/orchestrationV2";
import type { ProjectMemoryDeliveryState } from "@t3tools/contracts/projectMemory";
import type {
  ProviderAdapterV2AppContextEntry,
  ProviderAdapterTurnMessage,
} from "@t3tools/provider-core/server/ProviderAdapter";

export const PROJECT_MEMORY_APP_CONTEXT_KEY = "project_memory";
export const USER_MEMORY_APP_CONTEXT_KEY = "user_memory";

/** Reserved appContext keys that must never be autonomously replayed by provider adapters. */
export const RESERVED_MEMORY_APP_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  PROJECT_MEMORY_APP_CONTEXT_KEY,
  USER_MEMORY_APP_CONTEXT_KEY,
]);

const SLASH_COMMAND_PATTERN = /^\s*\/[^\s/]+(?:\s|$)/u;

export function isClearSlashCommandText(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  return trimmed === "/clear" || trimmed.startsWith("/clear ");
}

export function isMemoryEligibleTurn(input: {
  readonly message: Pick<
    ProviderAdapterTurnMessage,
    "text" | "attachments" | "createdBy" | "creationSource"
  >;
  readonly resume?: boolean | undefined;
}): boolean {
  if (input.resume === true) return false;
  if (
    isCompactionCommandMessage({
      role: "user",
      text: input.message.text,
      attachments: input.message.attachments,
      createdBy: input.message.createdBy,
      creationSource: input.message.creationSource,
    })
  ) {
    return false;
  }
  if (SLASH_COMMAND_PATTERN.test(input.message.text)) return false;
  return true;
}

export interface FrozenDeliveryView {
  readonly revision: number;
  readonly generation: number;
  readonly deliveryState: ProjectMemoryDeliveryState;
  readonly nativeThreadId: string | null;
  readonly entryCount: number;
  readonly renderedContent: string;
  readonly contentInvalidated: boolean;
}

export type NextDeliveryAction =
  | { readonly kind: "rebuild" }
  | { readonly kind: "empty" }
  | { readonly kind: "already_accepted" }
  | { readonly kind: "deliver_existing" }
  | { readonly kind: "redeliver_existing" };

export function nextDeliveryAction(input: {
  readonly existing: FrozenDeliveryView | null;
  readonly currentGeneration: number;
  readonly nativeThreadId: string | null;
  readonly freshContext: boolean;
  readonly forceRedeliverIfAccepted: boolean;
  readonly hasActiveEntries?: boolean | undefined;
}): NextDeliveryAction {
  const { existing } = input;
  if (existing === null) return { kind: "rebuild" };
  if (existing.contentInvalidated) return { kind: "rebuild" };
  if (existing.generation !== input.currentGeneration) return { kind: "rebuild" };
  if (input.freshContext) return { kind: "rebuild" };
  if (existing.entryCount === 0 && input.hasActiveEntries === true) {
    return { kind: "rebuild" };
  }
  if (existing.renderedContent.length === 0) {
    return existing.deliveryState === "accepted" ? { kind: "empty" } : { kind: "rebuild" };
  }
  const nativeThreadChanged =
    input.nativeThreadId !== null &&
    existing.nativeThreadId !== null &&
    existing.nativeThreadId !== input.nativeThreadId;
  if (existing.deliveryState === "accepted") {
    return nativeThreadChanged || input.forceRedeliverIfAccepted
      ? { kind: "redeliver_existing" }
      : { kind: "already_accepted" };
  }
  if (existing.deliveryState === "redeliverable-after-compaction") {
    return { kind: "redeliver_existing" };
  }
  return { kind: "deliver_existing" };
}

/**
 * Merges User Memory (most stable across threads) ahead of Project Memory and strips any
 * pre-existing reserved keys from base appContext to guarantee prefix-cache ordering and isolation.
 */
export function mergeMemoryAppContext(
  baseAppContext: ReadonlyArray<ProviderAdapterV2AppContextEntry>,
  entries: {
    readonly userMemory?: ProviderAdapterV2AppContextEntry | null | undefined;
    readonly projectMemory?: ProviderAdapterV2AppContextEntry | null | undefined;
  },
): ReadonlyArray<ProviderAdapterV2AppContextEntry> {
  const filtered = baseAppContext.filter(
    (entry) => !RESERVED_MEMORY_APP_CONTEXT_KEYS.has(entry.key),
  );
  const leading: ProviderAdapterV2AppContextEntry[] = [];
  if (entries.userMemory !== null && entries.userMemory !== undefined) {
    leading.push(entries.userMemory);
  }
  if (entries.projectMemory !== null && entries.projectMemory !== undefined) {
    leading.push(entries.projectMemory);
  }
  if (leading.length === 0) return filtered;
  return [...leading, ...filtered];
}
