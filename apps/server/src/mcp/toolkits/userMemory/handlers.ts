import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { UserMemoryEntry, UserMemoryError } from "@t3tools/contracts/userMemory";
import * as Effect from "effect/Effect";

import * as UserMemoryAccessPolicy from "../../../userMemory/UserMemoryAccessPolicy.ts";
import * as UserMemoryService from "../../../userMemory/UserMemoryService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { UserMemoryToolkit } from "./tools.ts";

function mapUserMemoryError(error: UserMemoryError): OrchestratorMcpFailure {
  switch (error.code) {
    case "access_denied":
    case "mode_disabled":
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: error.message,
      });
    case "budget_exceeded":
    case "not_found":
    case "pinned_confirmation_required":
    case "rate_limit_exceeded":
    case "secret_rejected":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });
    default:
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error.message,
      });
  }
}

function toUserEntryOutput(entry: UserMemoryEntry) {
  return {
    id: entry.id,
    status: entry.status,
    pinned: entry.pinned,
    title: entry.title,
    body: entry.body,
    tags: [...entry.tags],
    source: entry.source,
    supersedesEntryId: entry.supersedesEntryId ?? null,
    supersededByEntryId: entry.status === "archived" ? (entry.supersededByEntryId ?? null) : null,
    archiveReason: entry.status === "archived" ? entry.archiveReason : null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export const layer = McpToolAccess.toLayer(UserMemoryToolkit, {
  t3_user_memory_search: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({ operation: "mcp_read" });
      const result = yield* userMemory
        .searchEntries({
          environmentId: caller.environmentId,
          threadId: caller.threadId,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError(mapUserMemoryError));

      return {
        mode: caller.mode,
        totalMatched: result.totalMatched,
        truncated: result.truncated,
        results: result.hits.map((hit) => ({
          entryId: hit.id,
          status: hit.status,
          pinned: hit.pinned,
          title: hit.title,
          snippet: hit.snippet,
          tags: [...hit.tags],
          archiveReason: hit.archiveReason ?? null,
          updatedAt: hit.updatedAt,
        })),
      };
    }),
  ),
  t3_user_memory_get: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({ operation: "mcp_read" });
      const result = yield* userMemory
        .getEntriesByIds({
          environmentId: caller.environmentId,
          threadId: caller.threadId,
          originProjectId: caller.originProjectId,
          entryIds: input.entryIds,
        })
        .pipe(Effect.mapError(mapUserMemoryError));

      return {
        entries: result.entries.map(toUserEntryOutput),
        missingEntryIds: [...result.missingEntryIds],
      };
    }),
  ),
  t3_user_memory_write: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({ operation: "mcp_write" });
      if (caller.runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "User memory write requires an active run on the calling thread.",
        });
      }
      const result = yield* userMemory
        .writeEntry({
          environmentId: caller.environmentId,
          threadId: caller.threadId,
          originProjectId: caller.originProjectId,
          runId: caller.runId,
          providerDriver: caller.providerDriver,
          providerInstanceId: caller.providerInstanceId,
          title: input.title,
          body: input.body,
          requireActiveRun: true,
          ...(input.tags === undefined ? {} : { tags: input.tags }),
          ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
          ...(input.supersedesEntryId === undefined
            ? {}
            : { supersedesEntryId: input.supersedesEntryId }),
          ...(input.confirmPinned === undefined ? {} : { confirmPinned: input.confirmPinned }),
        })
        .pipe(Effect.mapError(mapUserMemoryError));

      return {
        entry: toUserEntryOutput(result.entry),
        deduplicated: result.deduplicated,
        demotedPinnedIds: [...result.demotedPinnedIds],
        evictedEntryIds: [...result.evictedEntryIds],
        revision: result.revision,
      };
    }),
  ),
  t3_user_memory_delete: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({ operation: "mcp_write" });
      if (caller.runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "User memory deletion requires an active run on the calling thread.",
        });
      }
      const result = yield* userMemory
        .deleteEntryByAgent({
          environmentId: caller.environmentId,
          threadId: caller.threadId,
          originProjectId: caller.originProjectId,
          runId: caller.runId,
          providerDriver: caller.providerDriver,
          providerInstanceId: caller.providerInstanceId,
          entryId: input.entryId,
          reason: input.reason,
          requireActiveRun: true,
          ...(input.confirmPinned === undefined ? {} : { confirmPinned: input.confirmPinned }),
          ...(input.replacement === undefined ? {} : { replacement: input.replacement }),
        })
        .pipe(Effect.mapError(mapUserMemoryError));

      return {
        deletedEntryId: result.deletedEntryId,
        replacementEntryId: result.replacementEntry?.id ?? null,
        replacementEntry:
          result.replacementEntry === null ? null : toUserEntryOutput(result.replacementEntry),
        tombstoneId: result.tombstoneId,
        revision: result.revision,
        idempotentReplay: result.idempotentReplay,
      };
    }),
  ),
});
