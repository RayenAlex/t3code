import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { selectStewardModel } from "./StewardModels.ts";
import {
  activeTurns,
  decodeSteward,
  encodeSteward,
  hold,
  invalid,
  type StewardState,
} from "./StewardStore.ts";
import { forkStewardWorkspace, readStewardSnapshot } from "./StewardWorkspace.ts";
import type { AgentModel, AgentResult, AgentTurn, WorkflowAgents } from "./WorkflowAgents.ts";
import type { WorkflowStore } from "./WorkflowStore.ts";

type Agents = WorkflowAgents["Service"];
type Store = WorkflowStore["Service"];
type Start = Parameters<Agents["start"]>[0];

export function chargeRecovery(state: StewardState, step: string) {
  const logical = step
    .replace(/\/retry\/\d+$/, "")
    .replace(/^(build\/runtime-verify\/\d+)\/\d+$/, "$1");
  const used = state.retries[logical] ?? 0;
  if (state.spent >= 10 || used >= 2 || state.stalled >= 3) {
    hold(state, state.stalled >= 3 ? "Replanning required" : "Recovery budget exhausted");
    return false;
  }
  state.spent++;
  state.retries[logical] = used + 1;
  return true;
}

export const settleStewardStop = Effect.fn("Steward.settleStop")(function* (
  store: Store,
  agents: Agents,
  runId: string,
  epoch: number,
) {
  const state = yield* store.steward.read(runId);
  if (state.phase !== "stopping" || state.epoch !== epoch) return state;
  const pending = activeTurns(state);
  const stopped = yield* Effect.forEach(
    pending,
    ({ turn }) =>
      turn === undefined
        ? Effect.succeed(false)
        : agents
            .interrupt(turn, { once: true })
            .pipe(Effect.timeout("15 seconds"), Effect.isSuccess),
    { concurrency: 4 },
  );
  const uncertain = pending.filter((_, index) => !stopped[index]);
  const old = state.workspace;
  const replacement =
    old && uncertain.length && uncertain.every((entry) => entry.writer && entry.turn)
      ? yield* forkStewardWorkspace({ ...old, runId, epoch }).pipe(
          Effect.timeout("30 seconds"),
          Effect.option,
        )
      : Option.none();
  return yield* store.steward.change(runId, (current) =>
    Effect.gen(function* () {
      if (current.epoch !== epoch || current.phase !== "stopping")
        return yield* invalid("Stale stop");
      if (uncertain.length) {
        if (old && !current.abandoned.includes(old.worktreePath))
          current.abandoned.push(old.worktreePath);
        if (
          !old ||
          Option.isNone(replacement) ||
          current.abandoned.includes(replacement.value.worktreePath)
        ) {
          hold(current, "Termination unconfirmed. Workspace quarantined.");
          return current;
        }
        current.workspace = { ...old, ...replacement.value };
        delete current.tested;
        delete current.audited;
      }
      for (const dispatch of activeTurns(current)) dispatch.finished = true;
      current.phase = current.target ?? "running";
      delete current.target;
      return current;
    }),
  );
});

export const startSteward = Effect.fn("Steward.start")(function* (
  store: Store,
  agents: Agents,
  input: Start,
) {
  const { runId, step } = input.origin;
  const row = yield* store.run(runId);
  if (!row?.input_json || !agents.stewardContext || input.environment) {
    return yield* invalid("No authoritative local steward context");
  }
  const config = decodeSteward(row.input_json) as {
    project: string;
    fastMode?: boolean;
    candidates?: AgentModel[];
  };
  const audit = step.startsWith("build/spec-audit/");
  const writer = !audit && step.startsWith("build/");
  const context = yield* agents.stewardContext(config.project, input.thread).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError((error) => invalid(error.message)),
  );
  const recovery = /\/retry\/[1-9]\d*$|^build\/runtime-verify\/\d+\/[1-9]\d*$/.test(step);
  return yield* store.steward.exclusive(
    runId,
    Effect.gen(function* () {
      const reserved = yield* store.steward.change(runId, (state) =>
        Effect.gen(function* () {
          if (state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
          const existing = state.dispatches[input.key];
          if (existing) {
            if (existing.epoch !== state.epoch || existing.finished)
              return yield* invalid("Stale dispatch");
            return existing;
          }
          if (
            (writer || audit) &&
            activeTurns(state).some((entry) => entry.writer || entry.audit)
          ) {
            return yield* invalid("Workspace already in use");
          }
          if (
            input.thread &&
            !Object.values(state.dispatches).some(
              (entry) =>
                entry.turn?.threadId === input.thread &&
                entry.writer === writer &&
                entry.audit === audit,
            )
          ) {
            return yield* invalid("Unowned steward thread");
          }
          const requested = context.threadModel ?? input.model;
          if (writer && state.mode === "verify" && !step.startsWith("build/runtime-verify/")) {
            return yield* invalid("Manual handback permits verification only");
          }
          const selection = selectStewardModel({
            providers: context.providers,
            requested,
            fallback: context.fallback,
            candidates: config.candidates ?? [],
            writers: state.writers,
            failed: recovery ? state.failed : [],
            audit,
            fast: config.fastMode === true,
            consent: false,
          });
          const consentKey = encodeSteward([
            input.key,
            state.writers,
            state.tested,
            requested,
            config.candidates,
          ]);
          const selected =
            selection.kind === "consent" && state.consent === consentKey
              ? selectStewardModel({
                  providers: context.providers,
                  requested,
                  fallback: context.fallback,
                  candidates: config.candidates ?? [],
                  writers: state.writers,
                  failed: recovery ? state.failed : [],
                  audit,
                  fast: false,
                  consent: true,
                })
              : selection;
          if (selected.kind !== "selected") {
            if (selected.kind === "consent") {
              state.phase = "consent";
              state.consentFor = consentKey;
              state.reason = selected.reason;
              state.epoch++;
            } else hold(state, selected.reason);
            return undefined;
          }
          if (
            audit &&
            (!state.tested || (state.writers.includes(selected.identity) && !selected.degraded))
          ) {
            return yield* invalid("Missing verified snapshot or independent audit");
          }
          if (recovery && !chargeRecovery(state, step)) return undefined;
          if (writer) {
            if (!state.writers.includes(selected.identity)) state.writers.push(selected.identity);
            delete state.tested;
            delete state.audited;
            delete state.consent;
            delete state.consentFor;
          }
          if (audit) {
            state.degraded = selected.degraded;
            delete state.consent;
            delete state.consentFor;
          }
          state.dispatches[input.key] = {
            epoch: state.epoch,
            identity: selected.identity,
            model: selected.model,
            writer,
            audit,
          };
          return state.dispatches[input.key];
        }),
      );
      const state = yield* store.steward.read(runId);
      if (!reserved) return yield* invalid(state.reason ?? "Steward needs attention");
      if (reserved.turn) return reserved.turn;
      const workspace = state.workspace;
      const sameThread =
        input.thread &&
        !(writer && state.mode === "verify") &&
        context.threadModel?.instanceId === reserved.model.instanceId &&
        context.threadModel.model === reserved.model.model &&
        (!(writer || audit) || (workspace && workspace.worktreePath === context.threadPath));
      const launch =
        writer || audit
          ? workspace
            ? {
                ...input.launch,
                workspace: {
                  type: "existing_worktree" as const,
                  worktreePath: workspace.worktreePath,
                  branch: workspace.branch,
                },
              }
            : input.launch
          : { ...input.launch, interactionMode: "plan" as const };
      if (
        (writer || audit) &&
        ((!workspace && launch?.workspace?.type !== "worktree") ||
          (workspace && state.abandoned.includes(workspace.worktreePath)))
      ) {
        return yield* invalid("Refusing an unverified workspace");
      }
      const launched = yield* agents
        .start({
          ...input,
          steward: true,
          model: reserved.model,
          project: config.project,
          thread: sameThread ? input.thread : undefined,
          launch: sameThread
            ? undefined
            : audit || (writer && state.mode === "verify")
              ? { ...launch, interactionMode: "plan" }
              : launch,
        })
        .pipe(Effect.timeout("60 seconds"), Effect.result);
      if (launched._tag === "Failure") {
        const reason = launched.failure.message;
        yield* store.steward.change(runId, (current) =>
          Effect.sync(() => {
            hold(current, `Launch outcome unknown: ${reason}`);
          }),
        );
        return yield* invalid(reason);
      }
      const turn = launched.success;
      const snapshot =
        writer && turn.worktreePath && !workspace
          ? yield* readStewardSnapshot(turn.worktreePath).pipe(Effect.option)
          : Option.none();
      yield* store.steward.change(runId, (current) =>
        Effect.gen(function* () {
          if (current.epoch !== reserved.epoch || current.phase !== "running")
            return yield* invalid("Stale launch");
          current.dispatches[input.key]!.turn = turn;
          if (
            Option.isSome(snapshot) &&
            turn.worktreePath &&
            snapshot.value.clean &&
            snapshot.value.projectRoot === context.projectRoot
          ) {
            current.workspace = {
              worktreePath: turn.worktreePath,
              branch: snapshot.value.branch,
              cleanSha: snapshot.value.sha,
              projectRoot: context.projectRoot,
            };
          }
        }),
      );
      return turn;
    }),
  );
});

export const finishSteward = Effect.fn("Steward.finish")(function* (
  store: Store,
  agents: Agents,
  runId: string,
  key: string,
  turn: AgentTurn,
  result: AgentResult,
) {
  return yield* store.steward.exclusive(
    runId,
    Effect.gen(function* () {
      const state = yield* store.steward.read(runId);
      const entry = state.dispatches[key];
      if (
        !entry ||
        entry.epoch !== state.epoch ||
        entry.turn?.turnId !== turn.turnId ||
        entry.turn.threadId !== turn.threadId ||
        entry.turn.worktreePath !== turn.worktreePath ||
        entry.turn.environment !== turn.environment ||
        (turn.worktreePath && state.abandoned.includes(turn.worktreePath))
      )
        return false;
      if (entry.finished) return true;
      const output =
        result.output && typeof result.output === "object" && !Array.isArray(result.output)
          ? (result.output as Record<string, Schema.Json>)
          : undefined;
      const path = turn.worktreePath ?? state.workspace?.worktreePath;
      const snapshot =
        (entry.writer || entry.audit) && path && result.ending === "completed"
          ? yield* readStewardSnapshot(path).pipe(Effect.option)
          : Option.none();
      const needsStop = yield* store.steward.change(runId, (current) =>
        Effect.gen(function* () {
          if (current.epoch !== entry.epoch) return yield* invalid("Stale agent completion");
          const failed =
            result.ending !== "completed" ||
            output === undefined ||
            output.passed === false ||
            output.allPassed === false ||
            (Array.isArray(output.scenarioChecks) &&
              output.scenarioChecks.some(
                (check) =>
                  !check ||
                  typeof check !== "object" ||
                  !("passed" in check) ||
                  check.passed !== true,
              ));
          if (failed) {
            current.stalled++;
            if (result.ending === "failed" && !current.failed.includes(entry.identity))
              current.failed.push(entry.identity);
          }
          if (result.ending !== "completed") {
            current.epoch++;
            current.phase = "stopping";
            return current.epoch;
          }
          current.dispatches[key]!.finished = true;
          if (
            !failed &&
            Option.isSome(snapshot) &&
            snapshot.value.clean &&
            path &&
            current.workspace?.worktreePath === path &&
            snapshot.value.projectRoot === current.workspace.projectRoot &&
            snapshot.value.branch === current.workspace.branch &&
            !current.abandoned.includes(path)
          ) {
            const sha = snapshot.value.sha;
            if (
              entry.writer &&
              output.commitSha === sha &&
              output.workingTreeClean === true &&
              (output.worktreePath === undefined || output.worktreePath === path) &&
              (output.branch === undefined || output.branch === current.workspace.branch)
            ) {
              if (current.workspace.cleanSha !== sha) current.stalled = 0;
              current.workspace.cleanSha = sha;
              if (
                output.passed === true &&
                Array.isArray(output.scenarioChecks) &&
                output.scenarioChecks.length > 0
              )
                current.tested = sha;
            }
            if (
              entry.audit &&
              output.reviewedCommitSha === sha &&
              current.tested === sha &&
              output.verdict === "approved" &&
              Array.isArray(output.blockingFindings) &&
              !output.blockingFindings.length
            )
              current.audited = sha;
          }
          return undefined;
        }),
      );
      if (needsStop !== undefined) yield* settleStewardStop(store, agents, runId, needsStop);
      return true;
    }),
  );
});
