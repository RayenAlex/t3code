import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProjectMemoryDeliveryState } from "@t3tools/contracts/projectMemory";
import type {
  ProviderAdapterV2AppContextEntry,
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnMessage,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import {
  isMemoryEligibleTurn,
  mergeMemoryAppContext,
  RESERVED_MEMORY_APP_CONTEXT_KEYS,
} from "../memory/MemoryDeliveryState.ts";
import * as ProjectMemoryAccessPolicy from "../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryDelivery from "../projectMemory/ProjectMemoryDelivery.ts";
import * as ProjectMemoryService from "../projectMemory/ProjectMemoryService.ts";
import * as UserMemoryAccessPolicy from "../userMemory/UserMemoryAccessPolicy.ts";
import * as UserMemoryDelivery from "../userMemory/UserMemoryDelivery.ts";
import * as UserMemoryService from "../userMemory/UserMemoryService.ts";

export { isMemoryEligibleTurn, RESERVED_MEMORY_APP_CONTEXT_KEYS };

export interface TurnMemoryDeliveryDeps {
  readonly project: ProjectMemoryDelivery.ProjectMemoryDeliveryDeps;
  readonly user: UserMemoryDelivery.UserMemoryDeliveryDeps;
}

export interface TurnMemoryTarget {
  readonly projectId: ProjectId;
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

export interface PreparedTurnMemoryDelivery {
  readonly project: ProjectMemoryDelivery.PreparedProjectMemoryDelivery;
  readonly user: UserMemoryDelivery.PreparedUserMemoryDelivery;
  readonly totalDeliveredBytes: number;
}

export const resolveTurnMemoryDeliveryDeps = Effect.gen(function* () {
  const projectMemory = yield* Effect.serviceOption(ProjectMemoryService.ProjectMemoryService);
  const projectAccessPolicy = yield* Effect.serviceOption(
    ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy,
  );
  const userMemory = yield* Effect.serviceOption(UserMemoryService.UserMemoryService);
  const userAccessPolicy = yield* Effect.serviceOption(
    UserMemoryAccessPolicy.UserMemoryAccessPolicy,
  );
  return {
    project: {
      projectMemory,
      accessPolicy: projectAccessPolicy,
    },
    user: {
      userMemory,
      accessPolicy: userAccessPolicy,
    },
  } satisfies TurnMemoryDeliveryDeps;
});

export const estimateTurnMemoryBytes = (
  deps: TurnMemoryDeliveryDeps,
  target: TurnMemoryTarget,
): Effect.Effect<number> =>
  Effect.all([
    UserMemoryDelivery.estimateTurnUserMemoryBytes(deps.user, target),
    ProjectMemoryDelivery.estimateTurnProjectMemoryBytes(deps.project, target),
  ]).pipe(Effect.map(([userBytes, projectBytes]) => userBytes + projectBytes));

export const handleTurnMemoryClearSlashCommand = (
  deps: TurnMemoryDeliveryDeps,
  target: Pick<
    TurnMemoryTarget,
    "environmentId" | "projectId" | "threadId" | "providerThread" | "message"
  >,
): Effect.Effect<void> =>
  Effect.all([
    UserMemoryDelivery.handleClearSlashCommandForUserMemory(deps.user, target),
    ProjectMemoryDelivery.handleClearSlashCommandForProjectMemory(deps.project, target),
  ]).pipe(Effect.asVoid);

export const prepareTurnMemoryDelivery = (
  deps: TurnMemoryDeliveryDeps,
  target: TurnMemoryTarget & { readonly markInFlight?: boolean | undefined },
): Effect.Effect<PreparedTurnMemoryDelivery> =>
  Effect.all([
    UserMemoryDelivery.prepareTurnUserMemoryDelivery(deps.user, target),
    ProjectMemoryDelivery.prepareTurnProjectMemoryDelivery(deps.project, target),
  ]).pipe(
    Effect.map(([user, project]) => ({
      project,
      user,
      totalDeliveredBytes: user.deliveredBytes + project.deliveredBytes,
    })),
  );

export function mergeTurnMemoryIntoAppContext(
  baseAppContext: ReadonlyArray<ProviderAdapterV2AppContextEntry>,
  prepared: PreparedTurnMemoryDelivery | undefined | null,
): ReadonlyArray<ProviderAdapterV2AppContextEntry> {
  return mergeMemoryAppContext(baseAppContext, {
    userMemory: prepared?.user.entry ?? null,
    projectMemory: prepared?.project.entry ?? null,
  });
}

export const markTurnMemoryCompacted = (
  deps: TurnMemoryDeliveryDeps,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId">;
    readonly compactionPreservesAppContext?: boolean | undefined;
  },
): Effect.Effect<void> =>
  Effect.all([
    UserMemoryDelivery.markUserMemoryCompacted(deps.user, input),
    ProjectMemoryDelivery.markProjectMemoryCompacted(deps.project, input),
  ]).pipe(Effect.asVoid);

export const settleTurnMemoryDelivery = (
  deps: TurnMemoryDeliveryDeps,
  input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<
      OrchestrationV2ProviderThread,
      "id" | "providerInstanceId" | "nativeThreadRef"
    >;
    readonly deliveryState: ProjectMemoryDeliveryState;
    readonly prepared?: PreparedTurnMemoryDelivery | null | undefined;
    readonly onlyIfCurrentStateIn?: ReadonlyArray<ProjectMemoryDeliveryState> | undefined;
  },
): Effect.Effect<void> => {
  const effects: Array<Effect.Effect<boolean>> = [];

  // CE-2 Guard: only settle reservations this turn actually owns with a non-empty matching nonce.
  const pmSnap = input.prepared?.project.snapshot ?? null;
  const pmNonce = input.prepared?.project.deliveryNonce ?? null;
  if (
    pmSnap !== null &&
    pmNonce !== null &&
    pmNonce.length > 0 &&
    pmSnap.appProviderThreadId === input.providerThread.id
  ) {
    effects.push(
      ProjectMemoryDelivery.settleProjectMemoryDelivery(deps.project, {
        environmentId: pmSnap.environmentId,
        projectId: pmSnap.projectId,
        threadId: input.threadId,
        providerThread: input.providerThread,
        deliveryState: input.deliveryState,
        expectedRevision: pmSnap.revision,
        expectedGeneration: pmSnap.generation,
        expectedDeliveryNonce: pmNonce,
        ...(input.onlyIfCurrentStateIn === undefined
          ? {}
          : { onlyIfCurrentStateIn: input.onlyIfCurrentStateIn }),
      }),
    );
  }

  const umSnap = input.prepared?.user.snapshot ?? null;
  const umNonce = input.prepared?.user.deliveryNonce ?? null;
  if (
    umSnap !== null &&
    umNonce !== null &&
    umNonce.length > 0 &&
    umSnap.appProviderThreadId === input.providerThread.id
  ) {
    effects.push(
      UserMemoryDelivery.settleUserMemoryDelivery(deps.user, {
        environmentId: umSnap.environmentId,
        threadId: input.threadId,
        providerThread: input.providerThread,
        deliveryState: input.deliveryState,
        expectedRevision: umSnap.revision,
        expectedGeneration: umSnap.generation,
        expectedDeliveryNonce: umNonce,
        ...(input.onlyIfCurrentStateIn === undefined
          ? {}
          : { onlyIfCurrentStateIn: input.onlyIfCurrentStateIn }),
      }),
    );
  }

  if (effects.length === 0) return Effect.void;
  return Effect.all(effects).pipe(Effect.asVoid);
};

/** Reverts a failed start/steer that transitioned snapshots to `pending`, guarded by nonce CAS. */
export const rollbackPreparedTurnMemoryPending = (
  deps: TurnMemoryDeliveryDeps,
  input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly providerThread: Pick<
      OrchestrationV2ProviderThread,
      "id" | "providerInstanceId" | "nativeThreadRef"
    >;
    readonly prepared: PreparedTurnMemoryDelivery | null | undefined;
  },
): Effect.Effect<void> => {
  const effects: Array<Effect.Effect<boolean>> = [];
  if (input.prepared?.project.mutatedToPending && input.prepared.project.snapshot !== null) {
    const snap = input.prepared.project.snapshot;
    effects.push(
      ProjectMemoryDelivery.settleProjectMemoryDelivery(deps.project, {
        environmentId: snap.environmentId,
        projectId: snap.projectId,
        threadId: input.threadId,
        providerThread: input.providerThread,
        deliveryState:
          input.prepared.project.previousDeliveryState === "pending"
            ? "dropped"
            : (input.prepared.project.previousDeliveryState ?? "dropped"),
        expectedRevision: snap.revision,
        expectedGeneration: snap.generation,
        expectedDeliveryNonce: input.prepared.project.deliveryNonce,
        onlyIfCurrentStateIn: ["pending"],
      }),
    );
  }
  if (input.prepared?.user.mutatedToPending && input.prepared.user.snapshot !== null) {
    const snap = input.prepared.user.snapshot;
    effects.push(
      UserMemoryDelivery.settleUserMemoryDelivery(deps.user, {
        environmentId: snap.environmentId,
        threadId: input.threadId,
        providerThread: input.providerThread,
        deliveryState:
          input.prepared.user.previousDeliveryState === "pending"
            ? "dropped"
            : (input.prepared.user.previousDeliveryState ?? "dropped"),
        expectedRevision: snap.revision,
        expectedGeneration: snap.generation,
        expectedDeliveryNonce: input.prepared.user.deliveryNonce,
        onlyIfCurrentStateIn: ["pending"],
      }),
    );
  }
  if (effects.length === 0) return Effect.void;
  return Effect.all(effects).pipe(Effect.asVoid);
};
