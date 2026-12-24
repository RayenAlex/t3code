import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import {
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryDeliveryState,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import type { UserMemoryFrozenSnapshot } from "@t3tools/contracts/userMemory";
import type {
  ProviderAdapterV2AppContextEntry,
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnMessage,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  isClearSlashCommandText,
  isMemoryEligibleTurn,
  USER_MEMORY_APP_CONTEXT_KEY,
} from "../memory/MemoryDeliveryState.ts";
import { UserMemoryAccessPolicy } from "./UserMemoryAccessPolicy.ts";
import { UserMemoryService } from "./UserMemoryService.ts";

export interface UserMemoryDeliveryDeps {
  readonly userMemory: Option.Option<UserMemoryService["Service"]>;
  readonly accessPolicy: Option.Option<UserMemoryAccessPolicy["Service"]>;
}

export interface UserMemoryTurnTarget {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly providerThread: Pick<
    OrchestrationV2ProviderThread,
    "id" | "providerInstanceId" | "nativeThreadRef"
  >;
  readonly session?: Pick<
    ProviderAdapterSessionRuntime,
    "needsAppContextRedelivery" | "compactionPreservesAppContext"
  >;
  readonly message: Pick<
    ProviderAdapterTurnMessage,
    "text" | "attachments" | "createdBy" | "creationSource" | "scheduledTaskId"
  >;
  readonly environmentId?: EnvironmentId | undefined;
  readonly freshContext?: boolean | undefined;
  readonly resume?: boolean | undefined;
  readonly isWebhookMessage?: boolean | undefined;
  readonly guestSender?: boolean | undefined;
}

export interface PreparedUserMemoryDelivery {
  readonly snapshot: UserMemoryFrozenSnapshot | null;
  readonly entry: ProviderAdapterV2AppContextEntry | null;
  readonly deliveredBytes: number;
  readonly deliveryNonce: string | null;
  readonly shouldDeliver: boolean;
  readonly previousDeliveryState: ProjectMemoryDeliveryState | null;
  readonly mutatedToPending: boolean;
  readonly blockedReason: ProjectMemoryAccessDenialReason | null;
}

/** Always uses immutable `frozenAt` so redeliveries keep identical prefix bytes. */
function toUserMemoryAppContextEntry(
  snapshot: Pick<UserMemoryFrozenSnapshot, "renderedContent" | "frozenAt">,
): ProviderAdapterV2AppContextEntry {
  return {
    key: USER_MEMORY_APP_CONTEXT_KEY,
    text: snapshot.renderedContent,
    updatedAt: snapshot.frozenAt,
  };
}

function estimateUserMemoryAppContextEntryBytes(entry: ProviderAdapterV2AppContextEntry): number {
  const updatedAtAttr = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return utf8ByteLength(
    `<external_${entry.key}${updatedAtAttr}>${entry.text}</external_${entry.key}>`,
  );
}

const emptyPrepared = (
  blockedReason: ProjectMemoryAccessDenialReason | null = null,
): PreparedUserMemoryDelivery => ({
  snapshot: null,
  entry: null,
  deliveredBytes: 0,
  deliveryNonce: null,
  shouldDeliver: false,
  previousDeliveryState: null,
  mutatedToPending: false,
  blockedReason,
});

const readNeedsAppContextRedelivery = (
  session: UserMemoryTurnTarget["session"],
  providerThread: UserMemoryTurnTarget["providerThread"],
): Effect.Effect<boolean> => {
  if (session?.needsAppContextRedelivery === undefined) {
    return Effect.succeed(false);
  }
  return session
    .needsAppContextRedelivery(providerThread as OrchestrationV2ProviderThread)
    .pipe(Effect.orElseSucceed(() => false));
};

export const estimateTurnUserMemoryBytes = (
  deps: UserMemoryDeliveryDeps,
  target: UserMemoryTurnTarget,
): Effect.Effect<number> => {
  if (Option.isNone(deps.userMemory) || Option.isNone(deps.accessPolicy)) {
    return Effect.succeed(0);
  }
  if (!isMemoryEligibleTurn({ message: target.message, resume: target.resume })) {
    return Effect.succeed(0);
  }
  const userMemory = deps.userMemory.value;
  const accessPolicy = deps.accessPolicy.value;

  return Effect.gen(function* () {
    const evaluation = yield* accessPolicy.evaluateAccess({
      operation: "snapshot_inject",
      ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
      threadId: target.threadId,
      route: "internal",
      ...(target.isWebhookMessage === undefined
        ? {}
        : { isWebhookMessage: target.isWebhookMessage }),
      ...(target.message.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: target.message.scheduledTaskId }),
      ...(target.guestSender === undefined ? {} : { guestSender: target.guestSender }),
    });
    if (evaluation.access.decision !== "allowed") {
      return 0;
    }
    const forceRedeliverIfAccepted = yield* readNeedsAppContextRedelivery(
      target.session,
      target.providerThread,
    );
    const peek = yield* userMemory.peekDeliverySnapshot({
      environmentId: evaluation.environmentId,
      threadId: target.threadId,
      appProviderThreadId: target.providerThread.id,
      providerInstanceId: target.providerThread.providerInstanceId,
      nativeThreadId: target.providerThread.nativeThreadRef?.nativeId ?? null,
      freshContext: target.freshContext === true,
      forceRedeliverIfAccepted,
    });
    if (!peek.shouldDeliver || peek.snapshot === null) {
      return 0;
    }
    return estimateUserMemoryAppContextEntryBytes(toUserMemoryAppContextEntry(peek.snapshot));
  }).pipe(Effect.orElseSucceed(() => 0));
};

export const handleClearSlashCommandForUserMemory = (
  deps: UserMemoryDeliveryDeps,
  target: Pick<UserMemoryTurnTarget, "threadId" | "providerThread" | "environmentId" | "message">,
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.userMemory)) {
    return Effect.succeed(false);
  }
  if (target.message.attachments.length > 0 || !isClearSlashCommandText(target.message.text)) {
    return Effect.succeed(false);
  }
  return deps.userMemory.value
    .resetFrozenSnapshotForClear({
      ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
      threadId: target.threadId,
      appProviderThreadId: target.providerThread.id,
      providerInstanceId: target.providerThread.providerInstanceId,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to reset frozen user memory snapshot on /clear.", {
          threadId: target.threadId,
          providerThreadId: target.providerThread.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
};

export const prepareTurnUserMemoryDelivery = (
  deps: UserMemoryDeliveryDeps,
  target: UserMemoryTurnTarget & { readonly markInFlight?: boolean | undefined },
): Effect.Effect<PreparedUserMemoryDelivery> => {
  if (Option.isNone(deps.userMemory) || Option.isNone(deps.accessPolicy)) {
    return Effect.succeed(emptyPrepared());
  }
  if (!isMemoryEligibleTurn({ message: target.message, resume: target.resume })) {
    return Effect.succeed(emptyPrepared());
  }
  const userMemory = deps.userMemory.value;
  const accessPolicy = deps.accessPolicy.value;
  const markInFlight = target.markInFlight !== false;

  return Effect.gen(function* () {
    const evaluation = yield* accessPolicy.evaluateAccess({
      operation: "snapshot_inject",
      ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
      threadId: target.threadId,
      route: "internal",
      ...(target.isWebhookMessage === undefined
        ? {}
        : { isWebhookMessage: target.isWebhookMessage }),
      ...(target.message.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: target.message.scheduledTaskId }),
      ...(target.guestSender === undefined ? {} : { guestSender: target.guestSender }),
    });
    if (evaluation.access.decision !== "allowed") {
      if (markInFlight) {
        yield* userMemory
          .markFrozenSnapshotDeliveryState({
            environmentId: evaluation.environmentId,
            threadId: target.threadId,
            appProviderThreadId: target.providerThread.id,
            providerInstanceId: target.providerThread.providerInstanceId,
            deliveryState: "dropped",
            onlyIfCurrentStateIn: ["pending", "redeliverable-after-compaction"],
          })
          .pipe(Effect.ignore);
      }
      return emptyPrepared(evaluation.access.reason);
    }

    const forceRedeliverIfAccepted = yield* readNeedsAppContextRedelivery(
      target.session,
      target.providerThread,
    );
    const prepared = yield* userMemory.prepareDeliverySnapshot({
      environmentId: evaluation.environmentId,
      threadId: target.threadId,
      appProviderThreadId: target.providerThread.id,
      providerInstanceId: target.providerThread.providerInstanceId,
      nativeThreadId: target.providerThread.nativeThreadRef?.nativeId ?? null,
      freshContext: target.freshContext === true,
      forceRedeliverIfAccepted,
      markInFlight,
    });
    if (!prepared.shouldDeliver || prepared.snapshot === null) {
      return {
        snapshot: prepared.snapshot,
        entry: null,
        deliveredBytes: 0,
        deliveryNonce: null,
        shouldDeliver: false,
        previousDeliveryState: prepared.previousDeliveryState,
        mutatedToPending: false,
        blockedReason: null,
      } satisfies PreparedUserMemoryDelivery;
    }

    const entry = toUserMemoryAppContextEntry(prepared.snapshot);
    return {
      snapshot: prepared.snapshot,
      entry,
      deliveredBytes: estimateUserMemoryAppContextEntryBytes(entry),
      deliveryNonce: prepared.snapshot.deliveryNonce ?? null,
      shouldDeliver: true,
      previousDeliveryState: prepared.previousDeliveryState,
      mutatedToPending:
        markInFlight &&
        prepared.snapshot.deliveryState === "pending" &&
        (prepared.previousDeliveryState !== "pending" ||
          prepared.snapshot.deliveryNonce !== (prepared.previousDeliveryNonce ?? null)),
      blockedReason: null,
    } satisfies PreparedUserMemoryDelivery;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to prepare user memory snapshot for delivery.", {
        threadId: target.threadId,
        providerThreadId: target.providerThread.id,
        cause,
      }).pipe(Effect.as(emptyPrepared())),
    ),
  );
};

export const markUserMemoryCompacted = (
  deps: UserMemoryDeliveryDeps,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId">;
    readonly compactionPreservesAppContext?: boolean | undefined;
  },
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.userMemory) || input.compactionPreservesAppContext === true) {
    return Effect.succeed(false);
  }
  return deps.userMemory.value
    .markFrozenSnapshotsCompacted({
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
    })
    .pipe(Effect.orElseSucceed(() => false));
};

export const settleUserMemoryDelivery = (
  deps: UserMemoryDeliveryDeps,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<
      OrchestrationV2ProviderThread,
      "id" | "providerInstanceId" | "nativeThreadRef"
    >;
    readonly deliveryState: ProjectMemoryDeliveryState;
    readonly expectedRevision?: number | undefined;
    readonly expectedGeneration?: number | undefined;
    readonly expectedDeliveryNonce?: string | null | undefined;
    readonly onlyIfCurrentStateIn?: ReadonlyArray<ProjectMemoryDeliveryState> | undefined;
  },
): Effect.Effect<boolean> => {
  if (Option.isNone(deps.userMemory)) {
    return Effect.succeed(false);
  }
  return deps.userMemory.value
    .markFrozenSnapshotDeliveryState({
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      threadId: input.threadId,
      appProviderThreadId: input.providerThread.id,
      providerInstanceId: input.providerThread.providerInstanceId,
      deliveryState: input.deliveryState,
      nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      ...(input.expectedGeneration === undefined
        ? {}
        : { expectedGeneration: input.expectedGeneration }),
      ...(input.expectedDeliveryNonce === undefined
        ? {}
        : { expectedDeliveryNonce: input.expectedDeliveryNonce }),
      ...(input.onlyIfCurrentStateIn === undefined
        ? {}
        : { onlyIfCurrentStateIn: input.onlyIfCurrentStateIn }),
    })
    .pipe(Effect.orElseSucceed(() => false));
};
