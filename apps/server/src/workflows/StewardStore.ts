import type { StewardStatus, WorkflowInterjectSignalInput } from "@t3tools/contracts/workflow";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { AgentModel, AgentTurn } from "./WorkflowAgents.ts";
import { WorkflowInputError } from "./Workflows.ts";

export const isSteward = (run: { workflow: string; version: number | bigint }) =>
  run.workflow === "chief-steward" && Number(run.version) >= 3;

export const invalid = (problem: string) => new WorkflowInputError({ problem });

export const encodeSteward = (value: unknown): string => JSON.stringify(value);
export const decodeSteward = (text: string): unknown => JSON.parse(text);

export type Dispatch = {
  epoch: number;
  model: AgentModel;
  identity: string;
  writer: boolean;
  audit: boolean;
  readOnlyVerify?: boolean;
  review?: boolean;
  development?: string;
  branch?: string;
  turn?: AgentTurn;
  finished?: boolean;
};

export interface StewardSliceCheckpoint {
  sliceId: string;
  sha: string;
  verifiedContracts: string[];
}

export interface StewardHostVerified {
  sha: string;
  obligationsVerified: boolean;
  verifiedObligationIds: string[];
  openSafetyObligationIds: string[];
}

export interface DevelopmentTime {
  startedAt: number;
  deadline: number;
  adaptive: boolean;
  reviewedAt?: number;
  lastReason?: "progress" | "background";
  activeElapsedMs?: number;
  activeStartedAt?: number;
  pausedAt?: number;
  remainingMs?: number;
}

export const activeDevelopmentElapsedMs = (timing: DevelopmentTime, now: number): number => {
  if (timing.activeElapsedMs !== undefined) {
    if (timing.activeStartedAt !== undefined && timing.pausedAt === undefined) {
      return timing.activeElapsedMs + Math.max(0, now - timing.activeStartedAt);
    }
    return timing.activeElapsedMs;
  }
  if (timing.pausedAt !== undefined) {
    return Math.max(0, timing.pausedAt - timing.startedAt);
  }
  return Math.max(0, now - timing.startedAt);
};

export const developmentRemainingCapMs = (
  timing: DevelopmentTime,
  now: number,
  limitMs: number,
): number => Math.max(0, limitMs - activeDevelopmentElapsedMs(timing, now));

export const pauseDevelopmentClock = (timing: DevelopmentTime, now: number): boolean => {
  if (timing.pausedAt !== undefined) return false;
  if (timing.activeStartedAt !== undefined) {
    timing.activeElapsedMs =
      (timing.activeElapsedMs ?? 0) + Math.max(0, now - timing.activeStartedAt);
    delete timing.activeStartedAt;
  } else if (timing.activeElapsedMs === undefined) {
    timing.activeElapsedMs = Math.max(0, now - timing.startedAt);
  }
  timing.pausedAt = now;
  timing.remainingMs = Math.max(0, timing.deadline - now);
  return true;
};

export const resumeDevelopmentClock = (timing: DevelopmentTime, now: number) => {
  if (timing.pausedAt === undefined) return;
  timing.activeElapsedMs ??= activeDevelopmentElapsedMs(timing, now);
  timing.deadline = now + (timing.remainingMs ?? Math.max(0, timing.deadline - timing.pausedAt));
  timing.activeStartedAt = now;
  delete timing.pausedAt;
  delete timing.remainingMs;
};

export const pauseDevelopmentClocks = (state: StewardState, now: number): boolean => {
  if (!state.development) return false;
  let changed = false;
  for (const timing of Object.values(state.development)) {
    if (pauseDevelopmentClock(timing, now)) changed = true;
  }
  return changed;
};

export interface StewardState {
  epoch: number;
  phase: StewardStatus["phase"];
  lastConsumedSeq: number;
  maxReceivedSeq: number;
  mode: "verify" | "continue";
  target?: "paused" | "takeover";
  reason?: string;
  spent: number;
  recoveryLimit?: number;
  retries: Record<string, number>;
  development?: Record<string, DevelopmentTime>;
  checkpoints?: StewardSliceCheckpoint[];
  launchFailures?: Array<{ step: string; attempt: number; at: number; reason: string }>;
  stalled: number;
  degraded: boolean;
  consent?: string;
  consentFor?: string;
  writers: string[];
  failed: string[];
  dispatches: Record<string, Dispatch>;
  abandoned: string[];
  workspace?: { worktreePath: string; branch: string; projectRoot: string; cleanSha: string };
  tested?: string;
  hostVerified?: StewardHostVerified;
  audited?: string;
  auditCandidate?: { sha: string; hasOpenSafety: boolean };
  knownSafetyFindingIds?: string[];
  openSafetyFindingIds?: string[];
  sealed?: string;
}

const initial = (): StewardState => ({
  epoch: 1,
  phase: "running",
  mode: "continue",
  spent: 0,
  retries: {},
  stalled: 0,
  lastConsumedSeq: 0,
  maxReceivedSeq: 0,
  degraded: false,
  writers: [],
  failed: [],
  dispatches: {},
  abandoned: [],
});

const STEWARD_RECOVERY_LIMIT = 10;
const STEWARD_SLICE_RECOVERY_BUDGET = 4;
const STEWARD_MAX_RECOVERY_LIMIT = 24;

const v4ScopeOf = (step: string): string | undefined => {
  const match = /^build\/(slice\/[a-zA-Z0-9_-]+|integration)\//.exec(step);
  return match?.[1]?.toLowerCase();
};

export const stewardRecoveryLimit = (state: StewardState, step?: string): number => {
  const scopes = new Set<string>();
  for (const key of Object.keys(state.retries)) {
    const scope = v4ScopeOf(key);
    if (scope) scopes.add(scope);
  }
  if (state.development) {
    for (const key of Object.keys(state.development)) {
      const scope = v4ScopeOf(key);
      if (scope) scopes.add(scope);
    }
  }
  if (state.checkpoints) {
    for (const checkpoint of state.checkpoints) {
      if (checkpoint.sliceId) scopes.add(`slice/${checkpoint.sliceId.toLowerCase()}`);
    }
  }
  if (step) {
    const scope = v4ScopeOf(step);
    if (scope) scopes.add(scope);
  }
  const dynamic = Math.max(
    STEWARD_RECOVERY_LIMIT,
    Math.min(STEWARD_MAX_RECOVERY_LIMIT, scopes.size * STEWARD_SLICE_RECOVERY_BUDGET),
  );
  return state.recoveryLimit === undefined || !Number.isFinite(state.recoveryLimit)
    ? dynamic
    : Math.max(
        STEWARD_RECOVERY_LIMIT,
        Math.min(STEWARD_MAX_RECOVERY_LIMIT, Math.trunc(state.recoveryLimit)),
      );
};

export const statusOf = (state: StewardState): StewardStatus => ({
  epoch: state.epoch,
  phase: state.phase,
  spent: state.spent,
  limit: stewardRecoveryLimit(state),
  lastConsumedSeq: state.lastConsumedSeq,
  maxReceivedSeq: state.maxReceivedSeq,
  degraded: state.degraded,
  ...(state.workspace && !state.abandoned.includes(state.workspace.worktreePath)
    ? { worktreePath: state.workspace.worktreePath }
    : {}),
  ...(state.reason ? { reason: state.reason } : {}),
});

export const activeTurns = (state: StewardState) =>
  Object.values(state.dispatches).filter((dispatch) => !dispatch.finished);

export function hold(state: StewardState, reason: string) {
  state.phase = "awaiting_human";
  state.reason = reason;
  delete state.consent;
  state.epoch++;
}

const interjection = Schema.Struct({
  text: Schema.String,
  author: Schema.optional(Schema.String),
  seatModelOverride: Schema.optional(
    Schema.Struct({
      seatRole: Schema.String,
      model: Schema.Struct({
        instanceId: Schema.String,
        model: Schema.String,
        options: Schema.optional(
          Schema.Array(
            Schema.Struct({
              id: Schema.String,
              value: Schema.Union([Schema.String, Schema.Boolean]),
            }),
          ),
        ),
      }),
    }),
  ),
});

export const applyControl = (
  state: StewardState,
  control: NonNullable<WorkflowInterjectSignalInput["control"]>,
) => {
  if (state.epoch !== control.epoch) return "Stale steward epoch";
  if (state.phase === "stopping") return "Termination is still pending";
  switch (control.action) {
    case "pause":
    case "takeover":
      if (state.abandoned.includes(state.workspace?.worktreePath ?? ""))
        return "Workspace quarantined";
      state.target = control.action === "pause" ? "paused" : "takeover";
      state.phase = activeTurns(state).length ? "stopping" : state.target;
      delete state.consent;
      delete state.audited;
      delete state.auditCandidate;
      if (!state.consentFor) delete state.tested;
      break;
    case "return_continue":
    case "return_verify":
      if (
        !["paused", "takeover", "awaiting_human"].includes(state.phase) ||
        activeTurns(state).length
      ) {
        return "Steward has not released its workspace";
      }
      if (state.abandoned.includes(state.workspace?.worktreePath ?? ""))
        return "Workspace quarantined";
      if (control.action === "return_verify" && !state.workspace) return "No workspace to verify";
      state.mode = control.action === "return_verify" ? "verify" : "continue";
      state.phase = state.consentFor ? "consent" : "running";
      delete state.target;
      break;
    case "consent":
      if (state.phase !== "consent" || !state.consentFor) return "No pending audit consent";
      state.consent = state.consentFor;
      state.phase = "running";
      break;
  }
  state.epoch++;
  delete state.reason;
  return undefined;
};

export function makeStewardStore(sql: SqlClient.SqlClient, changes: PubSub.PubSub<string>) {
  const locks = new Map<string, { lock: Semaphore.Semaphore; users: number }>();
  const exclusive = <Value, Failure, Env>(
    runId: string,
    effect: Effect.Effect<Value, Failure, Env>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = locks.get(runId) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
        entry.users++;
        locks.set(runId, entry);
        return entry;
      }),
      (entry) => entry.lock.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) locks.delete(runId);
        }),
    );
  const read = (runId: string) =>
    sql<{ state_json: string }>`
    SELECT state_json FROM workflow_steward WHERE run_id = ${runId}
  `.pipe(
      Effect.map(([row]) => (row ? (decodeSteward(row.state_json) as StewardState) : initial())),
      Effect.orDie,
    );

  const change = <Value>(
    runId: string,
    update: (state: StewardState) => Effect.Effect<Value, WorkflowInputError | SqlError.SqlError>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO workflow_steward (run_id, state_json)
      SELECT run_id, ${encodeSteward(initial())} FROM workflow_runs
      WHERE run_id = ${runId} AND workflow = 'chief-steward' AND version >= 3 AND ended_at IS NULL`;
          const [row] = yield* sql<{ revision: number; epoch: number; state_json: string }>`
      SELECT revision, epoch, state_json FROM workflow_steward JOIN workflow_runs USING(run_id)
      WHERE run_id = ${runId} AND ended_at IS NULL AND workflow = 'chief-steward' AND version >= 3`;
          if (!row) return yield* invalid("No active chief-steward@3+ run");
          const state = decodeSteward(row.state_json) as StewardState;
          const now = yield* Clock.currentTimeMillis;
          const value = yield* update(state);
          if (state.phase !== "running") {
            pauseDevelopmentClocks(state, now);
          }
          const updated = yield* sql`UPDATE workflow_steward SET revision = revision + 1,
      epoch = ${state.epoch}, phase = ${state.phase}, state_json = ${encodeSteward(state)},
      last_consumed_seq = ${state.lastConsumedSeq}, max_received_seq = ${state.maxReceivedSeq}
      WHERE run_id = ${runId} AND revision = ${row.revision} AND epoch = ${row.epoch}
        AND (${state.phase} <> 'delivered' OR last_consumed_seq = max_received_seq)
      RETURNING run_id`;
          if (!updated.length) return yield* invalid("Concurrent steward change");
          return value;
        }),
      )
      .pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap(() => PubSub.publish(changes, runId)),
      );

  const receive = (input: WorkflowInterjectSignalInput, session: string) =>
    change(input.runId, (state) =>
      Effect.gen(function* () {
        const { runId, messageId, control, value } = input;
        const request = encodeSteward({ control, value });
        const [seen] = yield* sql<{
          request_json: string;
        }>`SELECT request_json FROM workflow_steward_receipts
        WHERE run_id = ${runId} AND message_id = ${messageId}`;
        if (seen) {
          if (seen.request_json !== request)
            return yield* invalid("Conflicting steward message id");
          return { delivery: "already_delivered" as const, state };
        }
        if (state.phase === "delivered") return yield* invalid("Delivery is sealed");
        if (control) {
          const problem = applyControl(state, control);
          if (problem) return yield* invalid(problem);
        } else {
          if (!Schema.is(interjection)(value) || !value.text.trim())
            return yield* invalid("Invalid interjection");
          state.maxReceivedSeq++;
        }
        yield* sql`INSERT INTO workflow_steward_receipts(run_id, message_id, session_id, request_json, seq)
        VALUES (${runId}, ${messageId}, ${session}, ${request}, ${control ? null : state.maxReceivedSeq})`;
        return { delivery: control ? ("delivered" as const) : ("buffered" as const), state };
      }),
    );

  const drain = (runId: string, name: string) =>
    change(runId, (state) =>
      Effect.gen(function* () {
        if (state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
        const rows = yield* sql<{ message_id: string; request_json: string; seq: number }>`
      UPDATE workflow_steward_receipts SET consumed_by = ${name}
      WHERE run_id = ${runId} AND seq > ${state.lastConsumedSeq} AND consumed_by IS NULL
      AND NOT EXISTS (SELECT 1 FROM workflow_steward_receipts
        WHERE run_id = ${runId} AND consumed_by = ${name})
      RETURNING message_id, request_json, seq`;
        if (rows.length) state.lastConsumedSeq = state.maxReceivedSeq;
        const messages = yield* sql<{ message_id: string; request_json: string }>`
      SELECT message_id, request_json FROM workflow_steward_receipts
      WHERE run_id = ${runId} AND consumed_by = ${name} ORDER BY seq`;
        return messages.map((row) => ({
          ...(decodeSteward(row.request_json) as { value: Record<string, Schema.Json> }).value,
          messageId: row.message_id,
        }));
      }),
    );
  const recordLaunchFailure = (runId: string, step: string, attempt: number, reason: string) =>
    change(runId, (state) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const failures = state.launchFailures ?? [];
        failures.push({ step, attempt, at, reason });
        state.launchFailures = failures.slice(-20);
      }),
    );
  const pauseClocks = (runId: string) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ revision: number; epoch: number; state_json: string }>`
            SELECT revision, epoch, state_json FROM workflow_steward JOIN workflow_runs USING(run_id)
            WHERE run_id = ${runId} AND ended_at IS NULL AND workflow = 'chief-steward' AND version >= 3`;
          if (!row) return false;
          const state = decodeSteward(row.state_json) as StewardState;
          const now = yield* Clock.currentTimeMillis;
          if (!pauseDevelopmentClocks(state, now)) return false;
          yield* sql`UPDATE workflow_steward SET revision = revision + 1,
            state_json = ${encodeSteward(state)}
            WHERE run_id = ${runId} AND revision = ${row.revision} AND epoch = ${row.epoch}`;
          return true;
        }),
      )
      .pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap((changed) => (changed ? PubSub.publish(changes, runId) : Effect.void)),
        Effect.asVoid,
      );
  const resumeClock = (runId: string, step: string) =>
    change(runId, (state) =>
      Effect.gen(function* () {
        const timing = state.development?.[step];
        if (timing && state.phase === "running") {
          resumeDevelopmentClock(timing, yield* Clock.currentTimeMillis);
        }
        return timing;
      }),
    );
  return { read, change, receive, drain, exclusive, recordLaunchFailure, pauseClocks, resumeClock };
}
