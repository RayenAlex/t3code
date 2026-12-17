import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  activeTurns,
  applyControl,
  invalid,
  isSteward,
  type StewardState,
} from "./StewardStore.ts";
import {
  isStewardPathAbandoned,
  isStewardWorkspacePathMatch,
  readStewardSnapshot,
} from "./StewardWorkspace.ts";
import { claim, journaled, type InRun, type StepFailed } from "./workflow.ts";
import type { WorkflowStore } from "./WorkflowStore.ts";

export type Seal = {
  op: "seal";
  sha: string;
  runtimeSha: string;
  auditSha: string;
  worktreePath: string;
  hostResolvedNonSafety?: boolean;
  requireHostVerify?: boolean;
  obligationsSha?: string;
  allObligationsPassed?: boolean;
};

export type RecordHostVerify = {
  op: "recordHostVerify";
  sha: string;
  worktreePath: string;
  obligationsVerified?: boolean;
  verifiedObligationIds?: ReadonlyArray<string>;
  openSafetyObligationIds?: ReadonlyArray<string>;
};

const Receipt = Schema.Struct({
  sealed: Schema.Boolean,
  sealedSha: Schema.optional(Schema.String),
  messages: Schema.Array(Schema.Json),
  mode: Schema.Literals(["continue", "verify"]),
  worktreePath: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  degraded: Schema.Boolean,
});

const receipt = (
  state: StewardState,
  messages: ReadonlyArray<Schema.Json> = [],
): typeof Receipt.Type => ({
  sealed: state.phase === "delivered" && state.sealed !== undefined,
  ...(state.sealed ? { sealedSha: state.sealed } : {}),
  messages,
  mode: state.mode,
  degraded: state.degraded,
  ...(state.workspace
    ? { worktreePath: state.workspace.worktreePath, branch: state.workspace.branch }
    : {}),
});

export function canSeal(state: StewardState, request: Seal) {
  const hostVerifyValid =
    (request.requireHostVerify !== true ||
      (state.hostVerified?.sha === request.sha &&
        request.obligationsSha === request.sha &&
        request.allObligationsPassed === true)) &&
    (state.hostVerified === undefined ||
      state.hostVerified.sha !== request.sha ||
      (state.hostVerified.obligationsVerified === true &&
        state.hostVerified.openSafetyObligationIds.length === 0)) &&
    (request.obligationsSha === undefined || request.obligationsSha === request.sha) &&
    (request.allObligationsPassed === undefined || request.allObligationsPassed === true);
  return (
    state.phase === "signing" &&
    activeTurns(state).length === 0 &&
    state.workspace?.worktreePath === request.worktreePath &&
    !state.abandoned.includes(request.worktreePath) &&
    state.workspace.cleanSha === request.sha &&
    state.tested === request.sha &&
    hostVerifyValid &&
    (state.audited === request.sha ||
      (request.hostResolvedNonSafety === true &&
        state.auditCandidate?.sha === request.sha &&
        state.auditCandidate.hasOpenSafety === false)) &&
    request.runtimeSha === request.sha &&
    request.auditSha === request.sha &&
    state.lastConsumedSeq === state.maxReceivedSeq
  );
}

export const recordHostVerifySteward = Effect.fn("Steward.recordHostVerify")(function* (
  store: WorkflowStore["Service"],
  runId: string,
  request: RecordHostVerify,
) {
  const normalizedSha = request.sha.trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/i.test(normalizedSha)) {
    return yield* invalid("Host verification requires a full commit SHA");
  }
  const before = yield* store.steward.read(runId);
  if (before.phase !== "running") return yield* invalid(`Steward is ${before.phase}`);
  if (activeTurns(before).length > 0) {
    return yield* invalid("Cannot record host verification while an agent turn is active");
  }
  if (!before.workspace) return yield* invalid("No verified steward workspace");
  const pathMatches = yield* isStewardWorkspacePathMatch(
    request.worktreePath,
    before.workspace.worktreePath,
  );
  if (!pathMatches) {
    return yield* invalid("Host verification worktreePath does not match steward workspace");
  }
  if (
    (yield* isStewardPathAbandoned(request.worktreePath, before.abandoned)) ||
    (yield* isStewardPathAbandoned(before.workspace.worktreePath, before.abandoned))
  ) {
    return yield* invalid("Workspace quarantined");
  }
  const snapshot = yield* readStewardSnapshot(before.workspace.worktreePath).pipe(
    Effect.timeout("10 seconds"),
    Effect.option,
  );
  if (
    Option.isNone(snapshot) ||
    !snapshot.value.clean ||
    snapshot.value.sha !== normalizedSha ||
    snapshot.value.branch !== before.workspace.branch ||
    snapshot.value.projectRoot !== before.workspace.projectRoot
  ) {
    return yield* invalid("Host verification Git snapshot mismatch or dirty worktree");
  }
  return yield* store.steward.change(runId, (state) =>
    Effect.gen(function* () {
      if (state.epoch !== before.epoch || state.phase !== "running") {
        return yield* invalid("Host verification superseded");
      }
      if (activeTurns(state).length > 0) {
        return yield* invalid("Cannot record host verification while an agent turn is active");
      }
      if (
        !state.workspace ||
        state.workspace.worktreePath !== before.workspace?.worktreePath ||
        state.abandoned.includes(state.workspace.worktreePath)
      ) {
        return yield* invalid("Steward workspace changed during host verification");
      }
      if (state.workspace.cleanSha !== normalizedSha) {
        state.stalled = 0;
        delete state.audited;
        delete state.auditCandidate;
        delete state.openSafetyFindingIds;
      }
      state.workspace.cleanSha = normalizedSha;
      state.tested = normalizedSha;
      state.hostVerified = {
        sha: normalizedSha,
        obligationsVerified: request.obligationsVerified !== false,
        verifiedObligationIds: [...(request.verifiedObligationIds ?? [])],
        openSafetyObligationIds: [...(request.openSafetyObligationIds ?? [])],
      };
      return true;
    }),
  );
});

export const sealSteward = Effect.fn("Steward.seal")(function* (
  store: WorkflowStore["Service"],
  runId: string,
  request: Seal,
) {
  const before = yield* store.steward.change(runId, (state) =>
    Effect.gen(function* () {
      if (state.sealed === request.sha && state.phase === "delivered") return state;
      if (state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
      if (state.lastConsumedSeq !== state.maxReceivedSeq) return state;
      state.phase = "signing";
      if (!canSeal(state, request))
        return yield* invalid("Missing matching test, audit or Git evidence");
      return state;
    }),
  );
  if (before.phase !== "signing") return before.phase === "delivered";
  const snapshot = yield* readStewardSnapshot(request.worktreePath).pipe(
    Effect.timeout("10 seconds"),
    Effect.option,
  );
  return yield* store.steward.change(runId, (state) =>
    Effect.gen(function* () {
      if (state.epoch !== before.epoch || state.phase !== "signing")
        return yield* invalid("Sign-off superseded");
      if (
        Option.isNone(snapshot) ||
        !snapshot.value.clean ||
        snapshot.value.sha !== request.sha ||
        snapshot.value.branch !== state.workspace?.branch ||
        snapshot.value.projectRoot !== state.workspace?.projectRoot
      ) {
        state.phase = "awaiting_human";
        state.reason = "Final Git snapshot changed";
        state.epoch++;
        return false;
      }
      if (!canSeal(state, request)) {
        state.phase = "running";
        return false;
      }
      state.phase = "delivered";
      state.sealed = request.sha;
      return true;
    }),
  );
});

export const steward = Effect.fn("workflow.steward")(function* (
  name: string,
  request: { op: "checkpoint" | "drain" | "takeover" } | Seal | RecordHostVerify,
): Effect.fn.Return<typeof Receipt.Type, StepFailed, InRun> {
  const run = yield* claim(name);
  if (!isSteward(run))
    return yield* Effect.die(invalid("Steward controls require chief-steward@3+"));
  const { store, runId } = run;
  if (request.op === "takeover") {
    yield* journaled(
      run,
      name,
      `steward/${name}/takeover`,
      Schema.Boolean,
      store.steward.change(runId, (state) =>
        Effect.gen(function* () {
          if (state.phase === "takeover") return true;
          if (state.phase !== "running" || activeTurns(state).length)
            return yield* invalid("Workspace is not idle");
          const problem = applyControl(state, { action: "takeover", epoch: state.epoch });
          if (problem) return yield* invalid(problem);
          return true;
        }),
      ),
      true,
    );
  }
  if (request.op === "seal" && Number(run.version) >= 5 && request.requireHostVerify !== true) {
    return yield* Effect.die(invalid("Missing mandatory host verification"));
  }
  if (request.op === "recordHostVerify") {
    yield* journaled(
      run,
      name,
      `steward/${name}/host-verify`,
      Schema.Boolean,
      recordHostVerifySteward(store, runId, request),
      true,
    );
  }
  const sealed =
    request.op === "seal" &&
    (yield* journaled(
      run,
      name,
      `steward/${name}/seal`,
      Schema.Boolean,
      sealSteward(store, runId, request),
      true,
    ));
  return yield* journaled(
    run,
    name,
    `steward/${name}/receipt`,
    Receipt,
    Effect.gen(function* () {
      const messages =
        !sealed && (request.op === "drain" || request.op === "seal")
          ? yield* store.steward.drain(runId, name)
          : [];
      const state = yield* store.steward.read(runId);
      if (!sealed && state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
      if (request.op === "seal" && !sealed && messages.length === 0)
        return yield* invalid("Sign-off needs fresh evidence");
      return receipt(state, messages);
    }),
    true,
  );
});
