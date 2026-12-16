import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { activeTurns, invalid, isSteward, type StewardState } from "./StewardStore.ts";
import { readStewardSnapshot } from "./StewardWorkspace.ts";
import { claim, journaled, type InRun, type StepFailed } from "./workflow.ts";
import type { WorkflowStore } from "./WorkflowStore.ts";

type Seal = {
  op: "seal";
  sha: string;
  runtimeSha: string;
  auditSha: string;
  worktreePath: string;
  hostResolvedNonSafety?: boolean;
};

const Receipt = Schema.Struct({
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
  messages,
  mode: state.mode,
  degraded: state.degraded,
  ...(state.workspace
    ? { worktreePath: state.workspace.worktreePath, branch: state.workspace.branch }
    : {}),
});

function canSeal(state: StewardState, request: Seal) {
  return (
    state.phase === "signing" &&
    activeTurns(state).length === 0 &&
    state.workspace?.worktreePath === request.worktreePath &&
    !state.abandoned.includes(request.worktreePath) &&
    state.workspace.cleanSha === request.sha &&
    state.tested === request.sha &&
    (state.audited === request.sha ||
      (request.hostResolvedNonSafety === true &&
        state.auditCandidate?.sha === request.sha &&
        state.auditCandidate.hasOpenSafety === false)) &&
    request.runtimeSha === request.sha &&
    request.auditSha === request.sha &&
    state.lastConsumedSeq === state.maxReceivedSeq
  );
}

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
  request: { op: "checkpoint" | "drain" } | Seal,
): Effect.fn.Return<typeof Receipt.Type, StepFailed, InRun> {
  const run = yield* claim(name);
  if (!isSteward(run))
    return yield* Effect.die(invalid("Steward controls require chief-steward@3+"));
  const { store, runId } = run;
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
        !sealed && request.op !== "checkpoint" ? yield* store.steward.drain(runId, name) : [];
      const state = yield* store.steward.read(runId);
      if (!sealed && state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
      if (request.op === "seal" && !sealed && messages.length === 0)
        return yield* invalid("Sign-off needs fresh evidence");
      return receipt(state, messages);
    }),
    true,
  );
});
