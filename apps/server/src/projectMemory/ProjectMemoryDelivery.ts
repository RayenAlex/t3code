import {
  isCompactionCommandMessage,
  parseProjectMemorySnapshotEntryPreviews,
  type EnvironmentId,
  type OrchestrationV2ProviderThread,
  type ProjectId,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryDeliveryState,
  type ProjectMemoryFrozenSnapshot,
  type RunId,
  type ThreadId,
  utf8ByteLength,
} from "@t3tools/contracts";
import type {
  ProviderAdapterV2AppContextEntry,
  ProviderAdapterV2SessionRuntime,
  ProviderAdapterV2TurnMessage,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectMemoryAccessPolicy } from "./ProjectMemoryAccessPolicy.ts";
import { ProjectMemoryService } from "./ProjectMemoryService.ts";

export const PROJECT_MEMORY_APP_CONTEXT_KEY = "project_memory";

const SLASH_COMMAND_PATTERN = /^\s*\/[^\s/]+(?:\s|$)/u;

export interface ProjectMemoryDeliveryDeps {
  readonly projectMemory: Option.Option<ProjectMemoryService["Service"]>;
  readonly accessPolicy: Option.Option<ProjectMemoryAccessPolicy["Service"]>;
}

export interface ProjectMemoryTurnTarget {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly providerThread: Pick<
    OrchestrationV2ProviderThread,
    "id" | "providerInstanceId" | "nativeThreadRef"
  >;
  readonly session?: Pick<
    ProviderAdapterV2SessionRuntime,
    "needsAppContextRedelivery" | "compactionPreservesAppContext"
  >;
  readonly message: Pick<
    ProviderAdapterV2TurnMessage,
    "text" | "attachments" | "createdBy" | "creationSource" | "scheduledTaskId"
  >;
  readonly environmentId?: EnvironmentId | undefined;
  readonly freshContext?: boolean | undefined;
  readonly resume?: boolean | undefined;
  readonly isWebhookMessage?: boolean | undefined;
  readonly guestSender?: boolean | undefined;
}

export interface PreparedProjectMemoryDelivery {
  readonly snapshot: ProjectMemoryFrozenSnapshot | null;
  readonly entry: ProviderAdapterV2AppContextEntry | null;
  readonly deliveredBytes: number;
  readonly shouldDeliver: boolean;
  readonly previousDeliveryState: ProjectMemoryDeliveryState | null;
  readonly mutatedToPending: boolean;
  readonly blockedReason: ProjectMemoryAccessDenialReason | null;
}

const isClearSlashCommandText = (text: string): boolean => {
  const trimmed = text.trim().toLowerCase();
  return trimmed === "/clear" || trimmed.startsWith("/clear ");
};

export const isProjectMemoryEligibleTurn = (input: {
  readonly message: Pick<
    ProviderAdapterV2TurnMessage,
    "text" | "attachments" | "createdBy" | "creationSource"
  >;
  readonly resume?: boolean | undefined;
}): boolean => {
  if (input.resume === true) {
    return false;
  }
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
  if (SLASH_COMMAND_PATTERN.test(input.message.text)) {
    return false;
  }
  return true;
};

export function toProjectMemoryAppContextEntry(
  snapshot: Pick<ProjectMemoryFrozenSnapshot, "renderedContent" | "frozenAt" | "lastDeliveredAt">,
): ProviderAdapterV2AppContextEntry {
  return {
    key: PROJECT_MEMORY_APP_CONTEXT_KEY,
    text: snapshot.renderedContent,
    updatedAt: snapshot.lastDeliveredAt ?? snapshot.frozenAt,
  };
}

export function estimateProjectMemoryAppContextEntryBytes(
  entry: ProviderAdapterV2AppContextEntry,
): number {
  const updatedAtAttr = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  const wrapped = `<external_${entry.key}${updatedAtAttr}>${entry.text}</external_${entry.key}>`;
  return utf8ByteLength(wrapped);
}

export function mergeProjectMemoryIntoAppContext(
  baseAppContext: ReadonlyArray<ProviderAdapterV2AppContextEntry>,
  projectMemoryEntry: ProviderAdapterV2AppContextEntry | null,
): ReadonlyArray<ProviderAdapterV2AppContextEntry> {
  if (projectMemoryEntry === null) {
    return baseAppContext;
  }
  const filtered = baseAppContext.filter((entry) => entry.key !== PROJECT_MEMORY_APP_CONTEXT_KEY);
  return [projectMemoryEntry, ...filtered];
}

const emptyPreparedDelivery = (
  blockedReason: ProjectMemoryAccessDenialReason | null = null,
): PreparedProjectMemoryDelivery => ({
  snapshot: null,
  entry: null,
  deliveredBytes: 0,
  shouldDeliver: false,
  previousDeliveryState: null,
  mutatedToPending: false,
  blockedReason,
});

const readNeedsAppContextRedelivery = (
  session: ProjectMemoryTurnTarget["session"],
  providerThread: ProjectMemoryTurnTarget["providerThread"],
): Effect.Effect<boolean> => {
  if (session?.needsAppContextRedelivery === undefined) {
    return Effect.succeed(false);
  }
  return session
    .needsAppContextRedelivery(providerThread as OrchestrationV2ProviderThread)
    .pipe(Effect.orElseSucceed(() => false));
};

export const estimateTurnProjectMemoryBytes = (
  deps: ProjectMemoryDeliveryDeps,
  input: ProjectMemoryTurnTarget,
): Effect.Effect<number> => {
  if (Option.isNone(deps.projectMemory) || Option.isNone(deps.accessPolicy)) {
    return Effect.succeed(0);
  }
  if (!isProjectMemoryEligibleTurn({ message: input.message, resume: input.resume })) {
    return Effect.succeed(0);
  }
  const projectMemory = deps.projectMemory.value;
  const accessPolicy = deps.accessPolicy.value;

  return Effect.gen(function* () {
    const evaluation = yield* accessPolicy.evaluateAccess({
      operation: "snapshot_inject",
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId: input.threadId,
      scheduledTaskId: input.message.scheduledTaskId,
      isWebhookMessage: input.isWebhookMessage,
      guestSender: input.guestSender,
    });
    if (evaluation.access.decision !== "allowed") {
      return 0;
    }
    const forceRedeliverIfAccepted = yield* readNeedsAppContextRedelivery(
      input.session,
      input.providerThread,
    );
    const peek = yield* projectMemory.peekDeliverySnapshot({
      environmentId: evaluation.environmentId,
      projectId: evaluation.projectId ?? input.projectId,
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
      nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
      freshContext: input.freshContext === true,
      forceRedeliverIfAccepted,
    });
    if (!peek.shouldDeliver || peek.snapshot === null) {
      return 0;
    }
    return estimateProjectMemoryAppContextEntryBytes(toProjectMemoryAppContextEntry(peek.snapshot));
  }).pipe(Effect.orElseSucceed(() => 0));
};

export const handleClearSlashCommandForProjectMemory = (
  deps: ProjectMemoryDeliveryDeps,
  input: Pick<
    ProjectMemoryTurnTarget,
    "environmentId" | "projectId" | "threadId" | "providerThread" | "message"
  >,
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.projectMemory)) {
    return Effect.succeed(false);
  }
  if (input.message.attachments.length > 0 || !isClearSlashCommandText(input.message.text)) {
    return Effect.succeed(false);
  }
  const projectMemory = deps.projectMemory.value;
  return projectMemory
    .resetFrozenSnapshotForClear({
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      projectId: input.projectId,
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to reset frozen project memory snapshot on /clear.", {
          projectId: input.projectId,
          threadId: input.threadId,
          providerThreadId: input.providerThread.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
};

export const prepareTurnProjectMemoryDelivery = (
  deps: ProjectMemoryDeliveryDeps,
  input: ProjectMemoryTurnTarget & { readonly markInFlight?: boolean | undefined },
): Effect.Effect<PreparedProjectMemoryDelivery> => {
  if (Option.isNone(deps.projectMemory) || Option.isNone(deps.accessPolicy)) {
    return Effect.succeed(emptyPreparedDelivery());
  }
  if (!isProjectMemoryEligibleTurn({ message: input.message, resume: input.resume })) {
    return Effect.succeed(emptyPreparedDelivery());
  }
  const projectMemory = deps.projectMemory.value;
  const accessPolicy = deps.accessPolicy.value;
  const markInFlight = input.markInFlight !== false;

  return Effect.gen(function* () {
    const evaluation = yield* accessPolicy.evaluateAccess({
      operation: "snapshot_inject",
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId: input.threadId,
      scheduledTaskId: input.message.scheduledTaskId,
      isWebhookMessage: input.isWebhookMessage,
      guestSender: input.guestSender,
    });
    const targetProjectId = evaluation.projectId ?? input.projectId;
    if (evaluation.access.decision !== "allowed") {
      if (markInFlight) {
        yield* projectMemory
          .markFrozenSnapshotDeliveryState({
            environmentId: evaluation.environmentId,
            projectId: targetProjectId,
            threadId: input.threadId,
            appProviderThreadId: input.providerThread.id,
            providerInstanceId: input.providerThread.providerInstanceId,
            deliveryState: "dropped",
            onlyIfCurrentStateIn: ["pending", "redeliverable-after-compaction"],
          })
          .pipe(Effect.ignore);
      }
      return emptyPreparedDelivery(evaluation.access.reason);
    }

    const forceRedeliverIfAccepted = yield* readNeedsAppContextRedelivery(
      input.session,
      input.providerThread,
    );
    const prepared = yield* projectMemory.prepareDeliverySnapshot({
      environmentId: evaluation.environmentId,
      projectId: targetProjectId,
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
      nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
      freshContext: input.freshContext === true,
      forceRedeliverIfAccepted,
      markInFlight,
    });
    if (!prepared.shouldDeliver || prepared.snapshot === null) {
      return {
        snapshot: prepared.snapshot,
        entry: null,
        deliveredBytes: 0,
        shouldDeliver: false,
        previousDeliveryState: prepared.previousDeliveryState,
        mutatedToPending: false,
        blockedReason: null,
      } satisfies PreparedProjectMemoryDelivery;
    }

    const entry = toProjectMemoryAppContextEntry(prepared.snapshot);
    if (markInFlight && prepared.snapshot.entryCount > 0) {
      const deliveredAt = DateTime.formatIso(yield* DateTime.now);
      yield* projectMemory.publishEvent({
        type: "snapshot_delivered",
        projectId: prepared.snapshot.projectId,
        threadId: input.threadId,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        revision: prepared.snapshot.revision,
        entryCount: prepared.snapshot.entryCount,
        entries: parseProjectMemorySnapshotEntryPreviews(prepared.snapshot.renderedContent),
        deliveredAt,
      });
    }
    return {
      snapshot: prepared.snapshot,
      entry,
      deliveredBytes: estimateProjectMemoryAppContextEntryBytes(entry),
      shouldDeliver: true,
      previousDeliveryState: prepared.previousDeliveryState,
      mutatedToPending:
        markInFlight &&
        prepared.snapshot.deliveryState === "pending" &&
        prepared.previousDeliveryState !== "pending",
      blockedReason: null,
    } satisfies PreparedProjectMemoryDelivery;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to prepare project memory snapshot for delivery.", {
        projectId: input.projectId,
        threadId: input.threadId,
        providerThreadId: input.providerThread.id,
        cause,
      }).pipe(Effect.as(emptyPreparedDelivery())),
    ),
  );
};

export const markProjectMemoryCompacted = (
  deps: ProjectMemoryDeliveryDeps,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId">;
    readonly compactionPreservesAppContext?: boolean | undefined;
  },
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.projectMemory) || input.compactionPreservesAppContext === true) {
    return Effect.succeed(false);
  }
  const projectMemory = deps.projectMemory.value;
  return projectMemory
    .markFrozenSnapshotsCompacted({
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      projectId: input.projectId,
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to mark frozen project memory snapshot for redelivery.", {
          projectId: input.projectId,
          threadId: input.threadId,
          providerThreadId: input.providerThread.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
};

export const settleProjectMemoryDelivery = (
  deps: ProjectMemoryDeliveryDeps,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<
      OrchestrationV2ProviderThread,
      "id" | "providerInstanceId" | "nativeThreadRef"
    >;
    readonly deliveryState: ProjectMemoryDeliveryState;
    readonly expectedRevision?: number | undefined;
    readonly expectedGeneration?: number | undefined;
    readonly onlyIfCurrentStateIn?: ReadonlyArray<ProjectMemoryDeliveryState> | undefined;
  },
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.projectMemory)) {
    return Effect.succeed(false);
  }
  const projectMemory = deps.projectMemory.value;
  return projectMemory
    .markFrozenSnapshotDeliveryState({
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      projectId: input.projectId,
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
      deliveryState: input.deliveryState,
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      ...(input.expectedGeneration === undefined
        ? {}
        : { expectedGeneration: input.expectedGeneration }),
      nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
      ...(input.onlyIfCurrentStateIn === undefined
        ? {}
        : { onlyIfCurrentStateIn: input.onlyIfCurrentStateIn }),
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to settle frozen project memory delivery state.", {
          projectId: input.projectId,
          threadId: input.threadId,
          providerThreadId: input.providerThread.id,
          deliveryState: input.deliveryState,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
};
