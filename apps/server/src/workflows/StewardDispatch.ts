import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { selectStewardModel, selectStewardRelay } from "./StewardModels.ts";
import {
  activeDevelopmentElapsedMs,
  activeTurns,
  decodeSteward,
  developmentRemainingCapMs,
  encodeSteward,
  hold,
  invalid,
  pauseDevelopmentClock,
  stewardRecoveryLimit,
  type DevelopmentTime,
  type Dispatch,
  type StewardState,
} from "./StewardStore.ts";
import {
  forkStewardWorkspace,
  isStewardPathAbandoned,
  isStewardWorkspacePathMatch,
  resolveStewardCanonicalPath,
  stewardQuarantinePaths,
  verifyStewardWorkspace,
  type VerifiedStewardWorkspace,
} from "./StewardWorkspace.ts";
import type { AgentModel, AgentResult, AgentTurn, WorkflowAgents } from "./WorkflowAgents.ts";
import type { WorkflowStore } from "./WorkflowStore.ts";

type Agents = WorkflowAgents["Service"];
type Store = WorkflowStore["Service"];
type Start = Parameters<Agents["start"]>[0];
const MIN_FOLLOW_UP_MS = Duration.toMillis("1 minute");
export const DEVELOPMENT_LIMIT_MS = Duration.toMillis("2 hours");
export const DEVELOPMENT_LIMIT_REASON = "it was not done after 2h (STEWARD_DEVELOPMENT_LIMIT)";

const STEWARD_BUILD_SCOPE = "(?:(?:slice\\/[a-zA-Z0-9_-]+|integration)\\/)?";
const ENVIRONMENT_LAUNCH_FAILURE_RE =
  /not a git repository|worktree|failed to resolve the vcs driver|refusing an unverified workspace|environment_failure/i;
const STEWARD_DEVELOPMENT_PATTERN = new RegExp(
  `^build\\/${STEWARD_BUILD_SCOPE}(?:(?:implement|implement-verify|ce-tests)\\/\\d+|runtime-verify\\/\\d+(?:\\/\\d+)?)(?:\\/part\\/[1-9]\\d*)?$`,
);
const STEWARD_READ_ONLY_VERIFY_PATTERN = new RegExp(
  `^build\\/${STEWARD_BUILD_SCOPE}(?:evidence-verify|steward-triage)\\/\\d+(?:\\/retry\\/\\d+)?$`,
);
const STEWARD_AUDIT_PATTERN = new RegExp(
  `^build\\/${STEWARD_BUILD_SCOPE}spec-audit\\/\\d+(?:\\/part\\/[1-9]\\d*)?(?:\\/retry\\/\\d+)?$`,
);
const STEWARD_RUNTIME_VERIFY_PATTERN = new RegExp(
  `^build\\/${STEWARD_BUILD_SCOPE}runtime-verify\\/\\d+(?:\\/\\d+)?(?:\\/part\\/[1-9]\\d*)?(?:\\/retry\\/\\d+)?$`,
);
const STEWARD_RUNTIME_FIX_PATTERN = new RegExp(
  `^build\\/${STEWARD_BUILD_SCOPE}runtime-verify\\/\\d+\\/[1-9]\\d*$`,
);
const STEWARD_LOGICAL_RUNTIME_VERIFY_PATTERN = new RegExp(
  `^(build\\/${STEWARD_BUILD_SCOPE}runtime-verify\\/\\d+)\\/\\d+$`,
);

export interface StewardStepClassification {
  readonly audit: boolean;
  readonly readOnlyVerify: boolean;
  readonly triage: boolean;
  readonly writer: boolean;
  readonly review: boolean;
  readonly preflight: boolean;
  readonly runtimeVerify: boolean;
  readonly needsWorkspace: boolean;
  readonly development: string | undefined;
}

const STEWARD_STEP_ATTEMPT_SUFFIX_RE = /(?:\/(?:retry|superseded)\/\d+)+$/;
const stripStewardStepAttemptSuffix = (step: string) =>
  step.replace(STEWARD_STEP_ATTEMPT_SUFFIX_RE, "");

export const developmentStep = (step: string) => {
  const logical = stripStewardStepAttemptSuffix(step);
  return STEWARD_DEVELOPMENT_PATTERN.test(logical) ? logical : undefined;
};

export const classifyStewardStep = (step: string): StewardStepClassification => {
  const normalized = stripStewardStepAttemptSuffix(step);
  const preflight = normalized.startsWith("preflight/");
  const readOnlyVerify = STEWARD_READ_ONLY_VERIFY_PATTERN.test(normalized);
  const triage = readOnlyVerify && /(?:^|\/)steward-triage\/\d+$/.test(normalized);
  const audit =
    !readOnlyVerify &&
    (STEWARD_AUDIT_PATTERN.test(normalized) || normalized.startsWith("build/spec-audit/"));
  const writer = !audit && !readOnlyVerify && normalized.startsWith("build/");
  const review = normalized.startsWith("development-review/");
  const runtimeVerify =
    writer &&
    (STEWARD_RUNTIME_VERIFY_PATTERN.test(normalized) ||
      normalized.startsWith("build/runtime-verify/"));
  const development = writer ? developmentStep(normalized) : undefined;
  return {
    audit,
    readOnlyVerify,
    triage,
    writer,
    review,
    preflight,
    runtimeVerify,
    needsWorkspace: writer || audit || review || readOnlyVerify,
    development,
  };
};

const isJsonRecord = (value: Schema.Json): value is Record<string, Schema.Json> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const UNIDENTIFIED_SAFETY_FINDING_ID = "<unidentified-safety-finding>";

const isNonEmptyString = (value: Schema.Json | undefined): boolean =>
  typeof value === "string" && value.trim().length > 0;

const isSafetyFindingRecord = (
  item: Record<string, Schema.Json>,
  knownSafetyIds?: ReadonlySet<string>,
  safetyGoalIds?: ReadonlySet<string>,
): boolean =>
  item.category === "safety_data" ||
  item.safetyProtected === true ||
  (knownSafetyIds !== undefined &&
    typeof item.id === "string" &&
    knownSafetyIds.has(item.id.trim())) ||
  (safetyGoalIds !== undefined &&
    typeof item.goalId === "string" &&
    safetyGoalIds.has(item.goalId.trim()));

const isClosedWithProof = (item: Record<string, Schema.Json>): boolean =>
  isNonEmptyString(item.id) &&
  typeof item.id === "string" &&
  item.id.trim() !== UNIDENTIFIED_SAFETY_FINDING_ID &&
  item.status === "closed" &&
  isNonEmptyString(item.summary) &&
  isNonEmptyString(item.evidence);

const hasOpenSafetyFinding = (
  findings: ReadonlyArray<Schema.Json>,
  knownSafetyIds?: ReadonlySet<string>,
  safetyGoalIds?: ReadonlySet<string>,
): boolean =>
  findings.some(
    (item) =>
      !isJsonRecord(item) ||
      (isSafetyFindingRecord(item, knownSafetyIds, safetyGoalIds) && !isClosedWithProof(item)),
  );

const hasNoBlockingFindings = (
  output: Record<string, Schema.Json>,
  knownSafetyIds?: ReadonlySet<string>,
  safetyGoalIds?: ReadonlySet<string>,
): boolean => {
  if (Array.isArray(output.blockingFindings)) {
    if (output.blockingFindings.length > 0) return false;
    if (!Array.isArray(output.findings)) return true;
  } else if (!Array.isArray(output.findings)) {
    return false;
  }
  if (hasOpenSafetyFinding(output.findings, knownSafetyIds, safetyGoalIds)) return false;
  return output.findings.every(
    (item) =>
      isJsonRecord(item) &&
      item.status !== "waived" &&
      item.status !== "deferred" &&
      (item.severity === "non_blocking" || item.severity === "advisory" || isClosedWithProof(item)),
  );
};

export const reviewDevelopment = Effect.fn("Steward.reviewDevelopment")(function* (
  store: Store,
  agents: Agents,
  runId: string,
  step: string,
  turn: AgentTurn,
  timing: DevelopmentTime,
) {
  const now = yield* Clock.currentTimeMillis;
  const remainingCap = developmentRemainingCapMs(timing, now, DEVELOPMENT_LIMIT_MS);
  if (!timing.adaptive || !agents.stewardProgress || remainingCap <= 0) return undefined;
  const cap = now + remainingCap;
  const since = Math.max(
    timing.reviewedAt ?? timing.activeStartedAt ?? timing.startedAt,
    now - Duration.toMillis("10 minutes"),
  );
  const reason = yield* agents.stewardProgress(turn, runId, since).pipe(
    Effect.timeout(Duration.millis(Math.min(5_000, remainingCap))),
    Effect.orElseSucceed(() => undefined),
  );
  if (!reason || (reason === "background" && timing.lastReason === "background")) return undefined;
  const extra = Duration.toMillis(reason === "progress" ? "15 minutes" : "5 minutes");
  const deadline = Math.min(cap, timing.deadline + extra);
  return yield* store.steward
    .change(runId, (state) =>
      Effect.gen(function* () {
        const current = state.development?.[step];
        const owner = activeTurns(state).find(
          (entry) =>
            entry.writer &&
            entry.epoch === state.epoch &&
            entry.turn?.turnId === turn.turnId &&
            entry.turn.threadId === turn.threadId,
        );
        if (
          state.phase !== "running" ||
          !owner ||
          !current ||
          current.startedAt !== timing.startedAt
        )
          return yield* invalid("Stale development review");
        if (current.deadline !== timing.deadline) return current;
        const reviewedAt = yield* Clock.currentTimeMillis;
        if (reviewedAt >= deadline) return yield* invalid("Development review expired");
        current.reviewedAt = reviewedAt;
        current.lastReason = reason;
        current.deadline = deadline;
        return current;
      }),
    )
    .pipe(Effect.orElseSucceed(() => undefined));
});

export interface StewardFollowUp {
  readonly kind: "remind" | "retry" | "relay";
  readonly previousKey: string;
  readonly previousTurn: AgentTurn;
  readonly deadline: number;
}

interface StewardRunConfig {
  readonly project: string;
  readonly explicitTimeout: boolean;
  readonly fastMode: boolean;
  readonly candidates?: AgentModel[];
}

type ThreadWorkspaceProbe =
  | { readonly kind: "verified"; readonly workspace: VerifiedStewardWorkspace }
  | { readonly kind: "active" }
  | { readonly kind: "none" };

const addAbandonedPaths = (abandoned: string[], paths: ReadonlyArray<string>) => {
  for (const path of paths) {
    if (path && !abandoned.includes(path)) abandoned.push(path);
  }
};

const readStewardConfig = Effect.fn("Steward.readConfig")(function* (
  store: Store,
  runId: string,
): Effect.fn.Return<StewardRunConfig | undefined> {
  const row = yield* store.run(runId);
  if (!row?.input_json) return undefined;
  const parsed = decodeSteward(row.input_json);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const raw = parsed as {
    project?: unknown;
    fastMode?: unknown;
    candidates?: unknown;
    agentTimeout?: unknown;
  };
  if (typeof raw.project !== "string" || raw.project.trim() === "") return undefined;
  return {
    project: raw.project,
    explicitTimeout: typeof raw.agentTimeout === "string" && raw.agentTimeout.trim() !== "",
    fastMode: raw.fastMode === true,
    ...(Array.isArray(raw.candidates) ? { candidates: raw.candidates as AgentModel[] } : {}),
  };
});

const inspectThreadWorkspace = Effect.fn("Steward.inspectThreadWorkspace")(function* (
  agents: Agents,
  project: string,
  runId: string,
  threadId: string,
  expectedBranch: string | undefined,
  abandoned: ReadonlyArray<string>,
  options: {
    readonly requireClean?: boolean;
    readonly requireInactive?: boolean;
    readonly fallbackPath?: string | undefined;
  },
): Effect.fn.Return<ThreadWorkspaceProbe> {
  if (!agents.stewardContext) return { kind: "none" };
  const ctx = yield* agents
    .stewardContext(project, threadId)
    .pipe(Effect.timeout("10 seconds"), Effect.option);
  if (Option.isNone(ctx)) return { kind: "none" };
  if (ctx.value.threadRunId !== runId) return { kind: "none" };
  if (options.requireInactive && ctx.value.threadActive === true) return { kind: "active" };
  const threadPath = ctx.value.threadPath?.trim();
  if (!threadPath) return { kind: "none" };
  if (
    options.fallbackPath &&
    !(yield* isStewardWorkspacePathMatch(threadPath, options.fallbackPath))
  ) {
    return { kind: "none" };
  }
  const threadBranch = ctx.value.threadBranch?.trim() || undefined;
  const dispatchBranch = expectedBranch?.trim() || undefined;
  if (threadBranch && dispatchBranch && threadBranch !== dispatchBranch) {
    return { kind: "none" };
  }
  const verified = yield* verifyStewardWorkspace({
    projectRoot: ctx.value.projectRoot,
    worktreePath: threadPath,
    expectedBranch: threadBranch ?? dispatchBranch,
    abandoned,
    requireClean: options.requireClean,
  }).pipe(Effect.option);
  return Option.isSome(verified)
    ? { kind: "verified", workspace: verified.value }
    : { kind: "none" };
});

const recoverWorkspaceFromOwnedThreads = Effect.fn("Steward.recoverWorkspace")(function* (
  agents: Agents,
  project: string,
  runId: string,
  state: StewardState,
  options?: {
    readonly ignoreEmptyDispatchKey?: string | undefined;
    readonly extraConfirmedEntries?: ReadonlyArray<Dispatch> | undefined;
  },
): Effect.fn.Return<Option.Option<VerifiedStewardWorkspace>> {
  if (!agents.stewardContext) return Option.none();
  const extraConfirmed = new Set(options?.extraConfirmedEntries ?? []);
  for (const [key, entry] of Object.entries(state.dispatches)) {
    if (entry.finished || extraConfirmed.has(entry)) continue;
    if (key === options?.ignoreEmptyDispatchKey && entry.turn === undefined) continue;
    if (entry.writer || entry.audit || entry.readOnlyVerify) return Option.none();
  }

  const candidates = new Map<
    string,
    { branch: string | undefined; fallbackPath: string | undefined }
  >();
  for (const entry of Object.values(state.dispatches)) {
    if (!entry.writer) continue;
    if (!entry.finished && !extraConfirmed.has(entry)) continue;
    if (!entry.turn?.threadId || entry.turn.environment !== undefined) continue;
    const prev = candidates.get(entry.turn.threadId);
    candidates.set(entry.turn.threadId, {
      branch: entry.branch ?? prev?.branch,
      fallbackPath: entry.turn.worktreePath ?? prev?.fallbackPath,
    });
  }
  if (candidates.size === 0) return Option.none();

  const verifiedByCanonicalPath = new Map<string, VerifiedStewardWorkspace>();
  for (const [threadId, meta] of candidates) {
    const probe = yield* inspectThreadWorkspace(
      agents,
      project,
      runId,
      threadId,
      meta.branch,
      state.abandoned,
      { requireInactive: true, fallbackPath: meta.fallbackPath },
    );
    if (probe.kind === "active") return Option.none();
    if (probe.kind !== "verified") continue;
    const canonical = yield* resolveStewardCanonicalPath(probe.workspace.worktreePath);
    const seen = verifiedByCanonicalPath.get(canonical);
    if (seen && seen.branch !== probe.workspace.branch) return Option.none();
    verifiedByCanonicalPath.set(canonical, probe.workspace);
  }
  if (verifiedByCanonicalPath.size !== 1) return Option.none();
  const [only] = verifiedByCanonicalPath.values();
  return Option.some(only!);
});

export function chargeRecovery(state: StewardState, step: string) {
  const logical = stripStewardStepAttemptSuffix(step).replace(
    STEWARD_LOGICAL_RUNTIME_VERIFY_PATTERN,
    "$1",
  );
  const used = state.retries[logical] ?? 0;
  const limit = stewardRecoveryLimit(state, step);
  if (state.spent >= limit || used >= 2 || state.stalled >= 3) {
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
    ({ turn, writer, audit, review, readOnlyVerify }) =>
      turn === undefined
        ? Effect.succeed(false)
        : agents
            .interrupt(turn, {
              once: true,
              requireThreadIdle: writer || audit || review === true || readOnlyVerify === true,
            })
            .pipe(Effect.timeout("15 seconds"), Effect.isSuccess),
    { concurrency: 4 },
  );
  const uncertain = pending.filter((_, index) => !stopped[index]);
  const config = yield* readStewardConfig(store, runId);
  const old = state.workspace;

  const uncertainQuarantinePaths: Array<string> = [];
  if (uncertain.length > 0) {
    if (old) {
      uncertainQuarantinePaths.push(...(yield* stewardQuarantinePaths(old.worktreePath)));
    }
    for (const entry of uncertain) {
      if (entry.turn?.worktreePath) {
        uncertainQuarantinePaths.push(...(yield* stewardQuarantinePaths(entry.turn.worktreePath)));
      }
      if (
        entry.writer &&
        entry.turn?.threadId &&
        entry.turn.environment === undefined &&
        config &&
        agents.stewardContext
      ) {
        const ctx = yield* agents
          .stewardContext(config.project, entry.turn.threadId)
          .pipe(Effect.timeout("10 seconds"), Effect.option);
        if (Option.isSome(ctx) && ctx.value.threadRunId === runId && ctx.value.threadPath) {
          uncertainQuarantinePaths.push(...(yield* stewardQuarantinePaths(ctx.value.threadPath)));
        }
      }
    }
  }

  const replacement =
    old && uncertain.length && uncertain.every((entry) => entry.writer && entry.turn)
      ? yield* forkStewardWorkspace({ ...old, runId, epoch }).pipe(
          Effect.timeout("30 seconds"),
          Effect.option,
        )
      : Option.none();
  const replacementAbandoned =
    Option.isSome(replacement) &&
    (yield* isStewardPathAbandoned(replacement.value.worktreePath, [
      ...state.abandoned,
      ...uncertainQuarantinePaths,
    ]));

  const recovered =
    !old && uncertain.length === 0 && config
      ? yield* recoverWorkspaceFromOwnedThreads(agents, config.project, runId, state, {
          extraConfirmedEntries: pending,
        })
      : Option.none();

  return yield* store.steward.change(runId, (current) =>
    Effect.gen(function* () {
      if (current.epoch !== epoch || current.phase !== "stopping")
        return yield* invalid("Stale stop");
      if (uncertain.length) {
        addAbandonedPaths(current.abandoned, uncertainQuarantinePaths);
        if (
          !old ||
          Option.isNone(replacement) ||
          replacementAbandoned ||
          current.abandoned.includes(replacement.value.worktreePath)
        ) {
          hold(current, "Termination unconfirmed. Workspace quarantined.");
          return current;
        }
        current.workspace = { ...old, ...replacement.value };
        delete current.tested;
        delete current.hostVerified;
        delete current.audited;
        delete current.auditCandidate;
      } else if (
        !current.workspace &&
        Option.isSome(recovered) &&
        !current.abandoned.includes(recovered.value.worktreePath)
      ) {
        current.workspace = {
          worktreePath: recovered.value.worktreePath,
          branch: recovered.value.branch,
          cleanSha: recovered.value.sha,
          projectRoot: recovered.value.projectRoot,
        };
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
  followUp?: StewardFollowUp,
  timeoutMs?: number,
) {
  const { runId, step } = input.origin;
  const runRow = yield* store.run(runId);
  if (runRow === undefined || runRow.status === "cancelled" || runRow.ended_at !== null) {
    return yield* invalid("Run is no longer active");
  }
  const config = yield* readStewardConfig(store, runId);
  if (!config || !agents.stewardContext || input.environment) {
    return yield* invalid("No authoritative local steward context");
  }
  const stepInfo = classifyStewardStep(step);
  const {
    audit,
    readOnlyVerify,
    triage,
    writer,
    review,
    preflight,
    runtimeVerify,
    needsWorkspace,
    development,
  } = stepInfo;
  const context = yield* agents.stewardContext(config.project, input.thread).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError((error) => invalid(error.message)),
  );
  if (
    input.thread !== undefined &&
    context.threadRunId !== undefined &&
    context.threadRunId !== runId
  ) {
    return yield* invalid("Unowned steward thread");
  }
  const recovery =
    !preflight &&
    (!!followUp || /\/retry\/[1-9]\d*$/.test(step) || STEWARD_RUNTIME_FIX_PATTERN.test(step));
  return yield* store.steward.exclusive(
    runId,
    Effect.gen(function* () {
      const initialState = yield* store.steward.read(runId);
      if (initialState.phase !== "running") {
        return yield* invalid(`Steward is ${initialState.phase}`);
      }
      const previous = followUp && initialState.dispatches[followUp.previousKey];
      let timing = development ? initialState.development?.[development] : undefined;
      if (followUp && development && timing?.pausedAt !== undefined) {
        timing = yield* store.steward.resumeClock(runId, development);
      }
      const followDeadline = timing?.deadline ?? followUp?.deadline;
      if (followUp?.kind === "remind") {
        if (
          !previous?.turn ||
          previous.finished ||
          previous.epoch !== initialState.epoch ||
          previous.turn.threadId !== followUp.previousTurn.threadId ||
          previous.turn.threadId !== input.thread
        ) {
          return yield* invalid("Stale steward reminder");
        }
        if (previous.turn.turnId !== followUp.previousTurn.turnId) {
          if (previous.turn.receiptFor === followUp.previousTurn.turnId) return previous.turn;
          return yield* invalid("Stale steward reminder");
        }
        if (
          context.threadRunId !== runId ||
          context.threadModel?.instanceId !== previous.model.instanceId ||
          context.threadModel.model !== previous.model.model
        ) {
          return yield* invalid("Steward thread or model changed.");
        }
        if (needsWorkspace) {
          const checked = yield* inspectThreadWorkspace(
            agents,
            config.project,
            runId,
            previous.turn.threadId,
            initialState.workspace?.branch ?? previous.branch,
            initialState.abandoned,
            {
              requireClean: false,
              fallbackPath: initialState.workspace?.worktreePath ?? previous.turn.worktreePath,
            },
          );
          if (checked.kind !== "verified")
            return yield* invalid("Refusing an unverified workspace");
        }
        const left = (followDeadline ?? followUp.deadline) - (yield* Clock.currentTimeMillis);
        if (left < MIN_FOLLOW_UP_MS) return yield* invalid("Insufficient time for a reminder");
        const sent = yield* agents
          .start({
            ...input,
            steward: true,
            stewardReminderFor: previous.turn.turnId,
            launch: undefined,
            model: previous.model,
            project: config.project,
          })
          .pipe(Effect.timeout("15 seconds"), Effect.result);
        if (sent._tag === "Failure" || sent.success.threadId !== previous.turn.threadId) {
          yield* store.steward.change(runId, (current) =>
            Effect.sync(() => hold(current, "Launch outcome unknown: steward reminder")),
          );
          return yield* invalid("Launch outcome unknown: steward reminder");
        }
        const turn = {
          ...previous.turn,
          turnId: sent.success.turnId,
          ...(sent.success.turnId !== previous.turn.turnId
            ? { receiptFor: previous.turn.turnId }
            : {}),
        };
        yield* store.steward.change(runId, (current) =>
          Effect.gen(function* () {
            const entry = current.dispatches[followUp.previousKey];
            if (
              !entry ||
              entry.finished ||
              current.phase !== "running" ||
              current.epoch !== entry.epoch ||
              entry.turn?.turnId !== followUp.previousTurn.turnId
            ) {
              return yield* invalid("Stale steward reminder");
            }
            entry.turn = turn;
          }),
        );
        return turn;
      }
      const existingBefore = initialState.dispatches[input.key];
      if (
        followUp &&
        (!previous?.finished ||
          previous.turn?.turnId !== followUp.previousTurn.turnId ||
          previous.turn.threadId !== followUp.previousTurn.threadId ||
          previous.epoch + 1 !== initialState.epoch ||
          (needsWorkspace && !initialState.workspace))
      ) {
        return yield* invalid("Unconfirmed steward recovery");
      }
      if (existingBefore) {
        if (existingBefore.epoch !== initialState.epoch || existingBefore.finished) {
          return yield* invalid("Stale dispatch");
        }
        if (existingBefore.turn) return existingBefore.turn;
      } else {
        if (
          needsWorkspace &&
          activeTurns(initialState).some(
            (entry) => entry.writer || entry.audit || entry.review || entry.readOnlyVerify,
          )
        ) {
          return yield* invalid("Workspace already in use");
        }
        if (
          input.thread &&
          !Object.values(initialState.dispatches).some(
            (entry) =>
              entry.turn?.threadId === input.thread &&
              entry.writer === writer &&
              entry.audit === audit &&
              Boolean(entry.readOnlyVerify) === readOnlyVerify,
          )
        ) {
          return yield* invalid("Unowned steward thread");
        }
        if (writer && initialState.mode === "verify" && !runtimeVerify) {
          return yield* invalid("Manual handback permits verification only");
        }
      }

      let verifiedWorkspace: VerifiedStewardWorkspace | undefined;
      let recoveredWorkspace: VerifiedStewardWorkspace | undefined;
      if (needsWorkspace) {
        if (initialState.workspace) {
          const checked = yield* verifyStewardWorkspace({
            projectRoot: context.projectRoot,
            worktreePath: initialState.workspace.worktreePath,
            expectedBranch: initialState.workspace.branch,
            abandoned: initialState.abandoned,
            requireClean: false,
          }).pipe(Effect.option);
          if (
            Option.isNone(checked) ||
            !(yield* isStewardWorkspacePathMatch(
              checked.value.projectRoot,
              initialState.workspace.projectRoot,
            ))
          ) {
            return yield* invalid("Refusing an unverified workspace");
          }
          verifiedWorkspace = checked.value;
        } else {
          const recovered = yield* recoverWorkspaceFromOwnedThreads(
            agents,
            config.project,
            runId,
            initialState,
            { ignoreEmptyDispatchKey: existingBefore ? input.key : undefined },
          );
          if (Option.isSome(recovered)) {
            if (input.launch?.workspace?.type === "existing_worktree") {
              const pathMatches = yield* isStewardWorkspacePathMatch(
                input.launch.workspace.worktreePath,
                recovered.value.worktreePath,
              );
              const requestedBranch = input.launch.workspace.branch?.trim();
              if (!pathMatches || (requestedBranch && requestedBranch !== recovered.value.branch)) {
                return yield* invalid("Refusing an unverified workspace");
              }
            }
            verifiedWorkspace = recovered.value;
            recoveredWorkspace = recovered.value;
          } else if (
            audit ||
            review ||
            readOnlyVerify ||
            development?.includes("/part/") ||
            input.thread !== undefined ||
            input.launch?.workspace?.type !== "worktree"
          ) {
            return yield* invalid("Refusing an unverified workspace");
          }
        }
      }

      const threadMatchesWorkspace =
        verifiedWorkspace !== undefined &&
        typeof context.threadPath === "string" &&
        context.threadPath.trim() !== "" &&
        (yield* isStewardWorkspacePathMatch(verifiedWorkspace.worktreePath, context.threadPath));

      if (
        followUp &&
        (followDeadline ?? followUp.deadline) - (yield* Clock.currentTimeMillis) < MIN_FOLLOW_UP_MS
      ) {
        if (existingBefore) {
          yield* store.steward.change(runId, (state) =>
            Effect.sync(() =>
              hold(state, "Launch outcome unknown: recovery interrupted before deadline"),
            ),
          );
        }
        return yield* invalid("Insufficient time for model recovery");
      }
      const logicalRetryKey = stripStewardStepAttemptSuffix(step).replace(
        STEWARD_LOGICAL_RUNTIME_VERIFY_PATTERN,
        "$1",
      );
      let chargedRecoveryHere = false;
      let priorDevelopmentTiming: DevelopmentTime | undefined;
      const reserved = yield* store.steward.change(runId, (state) =>
        Effect.gen(function* () {
          if (state.phase !== "running") return yield* invalid(`Steward is ${state.phase}`);
          if (state.epoch !== initialState.epoch) return yield* invalid("Stale dispatch");
          if (!state.workspace && recoveredWorkspace) {
            if (state.abandoned.includes(recoveredWorkspace.worktreePath)) {
              return yield* invalid("Refusing an unverified workspace");
            }
            state.workspace = {
              worktreePath: recoveredWorkspace.worktreePath,
              branch: recoveredWorkspace.branch,
              cleanSha: recoveredWorkspace.sha,
              projectRoot: recoveredWorkspace.projectRoot,
            };
          }
          const existing = state.dispatches[input.key];
          if (existing) {
            if (existing.epoch !== state.epoch || existing.finished)
              return yield* invalid("Stale dispatch");
            return existing;
          }
          if (
            needsWorkspace &&
            activeTurns(state).some(
              (entry) => entry.writer || entry.audit || entry.review || entry.readOnlyVerify,
            )
          ) {
            return yield* invalid("Workspace already in use");
          }
          if (
            input.thread &&
            !Object.values(state.dispatches).some(
              (entry) =>
                entry.turn?.threadId === input.thread &&
                entry.writer === writer &&
                entry.audit === audit &&
                Boolean(entry.readOnlyVerify) === readOnlyVerify,
            )
          ) {
            return yield* invalid("Unowned steward thread");
          }
          if (writer && state.mode === "verify" && !runtimeVerify) {
            return yield* invalid("Manual handback permits verification only");
          }
          if (
            needsWorkspace &&
            ((!state.workspace &&
              (audit ||
                review ||
                readOnlyVerify ||
                input.thread !== undefined ||
                input.launch?.workspace?.type !== "worktree")) ||
              (state.workspace && state.abandoned.includes(state.workspace.worktreePath)))
          ) {
            return yield* invalid("Refusing an unverified workspace");
          }
          const requested =
            followUp?.kind === "relay"
              ? selectStewardRelay({
                  providers: context.providers,
                  candidates: config.candidates ?? [],
                  writers: state.writers,
                  failed: state.failed,
                  audit,
                  fast: config.fastMode,
                })
              : (previous?.model ?? context.threadModel ?? input.model);
          if (followUp && !requested) return yield* invalid("No authorized alternate model");
          const selection = selectStewardModel({
            providers: context.providers,
            requested,
            fallback: context.fallback,
            candidates: followUp ? [] : (config.candidates ?? []),
            writers: state.writers,
            failed: recovery && followUp?.kind !== "retry" ? state.failed : [],
            audit,
            fast: !followUp && config.fastMode === true,
            consent: false,
          });
          if (
            followUp &&
            (selection.kind !== "selected" ||
              (followUp.kind === "retry" && selection.identity !== previous?.identity))
          ) {
            return yield* invalid("Cannot recover with the authorized model");
          }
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
          if (triage && state.writers.includes(selected.identity)) {
            return yield* invalid("Arbitration requires an independent non-writer model");
          }
          if (recovery) {
            if (!chargeRecovery(state, step)) return undefined;
            chargedRecoveryHere = true;
          }
          if (development && !followUp) {
            const now = yield* Clock.currentTimeMillis;
            const existingTiming = state.development?.[development];
            priorDevelopmentTiming = existingTiming ? { ...existingTiming } : undefined;
            const startedAt = existingTiming ? existingTiming.startedAt : now;
            const elapsed = existingTiming ? activeDevelopmentElapsedMs(existingTiming, now) : 0;
            const remainingCap = Math.max(0, DEVELOPMENT_LIMIT_MS - elapsed);
            if (remainingCap <= 0) return yield* invalid(DEVELOPMENT_LIMIT_REASON);
            state.development ??= {};
            state.development[development] = {
              startedAt,
              deadline: now + Math.min(timeoutMs ?? remainingCap, remainingCap),
              adaptive: !config.explicitTimeout && timeoutMs !== undefined,
              activeElapsedMs: elapsed,
              activeStartedAt: now,
            };
          }
          if (writer) {
            if (!state.writers.includes(selected.identity)) state.writers.push(selected.identity);
            delete state.tested;
            delete state.hostVerified;
            delete state.audited;
            delete state.auditCandidate;
            delete state.consent;
            delete state.consentFor;
          }
          if (audit) {
            state.degraded = selected.degraded;
            delete state.audited;
            delete state.auditCandidate;
            delete state.consent;
            delete state.consentFor;
          }
          const requestedBranch =
            writer &&
            !state.workspace &&
            input.launch?.workspace?.type === "worktree" &&
            input.launch.workspace.branch &&
            !isTemporaryWorktreeBranch(input.launch.workspace.branch)
              ? input.launch.workspace.branch
              : undefined;
          state.dispatches[input.key] = {
            epoch: state.epoch,
            identity: selected.identity,
            model: selected.model,
            writer,
            audit,
            ...(readOnlyVerify ? { readOnlyVerify: true } : {}),
            ...(review ? { review: true } : {}),
            ...(development ? { development } : {}),
            ...(requestedBranch ? { branch: requestedBranch } : {}),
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
        (!review || followUp?.kind === "retry") &&
        !(writer && state.mode === "verify") &&
        context.threadModel?.instanceId === reserved.model.instanceId &&
        context.threadModel.model === reserved.model.model &&
        (!needsWorkspace || threadMatchesWorkspace);
      const launch = needsWorkspace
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
      const launchDeadline = development
        ? state.development?.[development]?.deadline
        : followDeadline;
      const remaining =
        launchDeadline === undefined ? 60_000 : launchDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) {
        yield* store.steward.change(runId, (current) =>
          Effect.sync(() =>
            hold(current, "Launch outcome unknown: development deadline passed during dispatch"),
          ),
        );
        return yield* invalid("Development deadline passed during dispatch");
      }
      const launchTimeout = Duration.millis(Math.min(60_000, remaining));
      const launched = yield* agents
        .start({
          ...input,
          steward: true,
          model: reserved.model,
          project: config.project,
          thread: sameThread ? input.thread : undefined,
          launch: sameThread
            ? undefined
            : audit || review || readOnlyVerify || (writer && state.mode === "verify")
              ? { ...launch, interactionMode: "plan" }
              : launch,
        })
        .pipe(Effect.timeout(launchTimeout), Effect.result);
      if (launched._tag === "Failure") {
        const reason = launched.failure.message;
        const isEnvLaunchError = ENVIRONMENT_LAUNCH_FAILURE_RE.test(reason);
        yield* store.steward.change(runId, (current) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (isEnvLaunchError) {
              if (current.dispatches[input.key]?.turn === undefined) {
                delete current.dispatches[input.key];
              }
              if (chargedRecoveryHere) {
                current.spent = Math.max(0, current.spent - 1);
                const prevRetries = current.retries[logicalRetryKey] ?? 0;
                if (prevRetries <= 1) delete current.retries[logicalRetryKey];
                else current.retries[logicalRetryKey] = prevRetries - 1;
              }
              if (development) {
                if (priorDevelopmentTiming) {
                  current.development ??= {};
                  current.development[development] = { ...priorDevelopmentTiming };
                  pauseDevelopmentClock(current.development[development]!, now);
                } else if (current.development?.[development]) {
                  delete current.development[development];
                }
              }
            }
            hold(current, `Launch outcome unknown: ${reason}`);
          }),
        );
        return yield* invalid(reason);
      }
      let turn = launched.success;
      let boundWorkspace: Option.Option<VerifiedStewardWorkspace> = Option.none();
      if (writer && !workspace) {
        if (turn.worktreePath) {
          boundWorkspace = yield* verifyStewardWorkspace({
            projectRoot: context.projectRoot,
            worktreePath: turn.worktreePath,
            expectedBranch: reserved.branch,
            abandoned: state.abandoned,
            requireClean: true,
          }).pipe(Effect.option);
        } else {
          const probe = yield* inspectThreadWorkspace(
            agents,
            config.project,
            runId,
            turn.threadId,
            reserved.branch,
            state.abandoned,
            { requireClean: true, requireInactive: false },
          );
          if (probe.kind === "verified") {
            boundWorkspace = Option.some(probe.workspace);
          }
        }
        if (Option.isSome(boundWorkspace)) {
          turn = { ...turn, worktreePath: boundWorkspace.value.worktreePath };
        }
      }
      yield* store.steward.change(runId, (current) =>
        Effect.gen(function* () {
          if (current.epoch !== reserved.epoch || current.phase !== "running")
            return yield* invalid("Stale launch");
          current.dispatches[input.key]!.turn = turn;
          if (
            Option.isSome(boundWorkspace) &&
            !current.workspace &&
            !current.abandoned.includes(boundWorkspace.value.worktreePath)
          ) {
            current.workspace = {
              worktreePath: boundWorkspace.value.worktreePath,
              branch: boundWorkspace.value.branch,
              cleanSha: boundWorkspace.value.sha,
              projectRoot: boundWorkspace.value.projectRoot,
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
  owesOutput = true,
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
        (turn.worktreePath && (yield* isStewardPathAbandoned(turn.worktreePath, state.abandoned)))
      )
        return false;
      if (entry.finished) return true;
      const output =
        result.output && typeof result.output === "object" && !Array.isArray(result.output)
          ? (result.output as Record<string, Schema.Json>)
          : undefined;
      let verifiedSnapshot: Option.Option<VerifiedStewardWorkspace> = Option.none();
      if ((entry.writer || entry.audit || entry.readOnlyVerify) && result.ending === "completed") {
        if (state.workspace) {
          const turnMatches =
            turn.worktreePath === undefined ||
            (yield* isStewardWorkspacePathMatch(turn.worktreePath, state.workspace.worktreePath));
          if (turnMatches) {
            verifiedSnapshot = yield* verifyStewardWorkspace({
              projectRoot: state.workspace.projectRoot,
              worktreePath: state.workspace.worktreePath,
              expectedBranch: state.workspace.branch,
              abandoned: state.abandoned,
              requireClean: false,
            }).pipe(Effect.option);
          }
        } else if (entry.writer && entry.turn.environment === undefined) {
          const config = yield* readStewardConfig(store, runId);
          if (config && agents.stewardContext) {
            const probe = yield* inspectThreadWorkspace(
              agents,
              config.project,
              runId,
              turn.threadId,
              entry.branch,
              state.abandoned,
              {
                requireClean: false,
                requireInactive: false,
                fallbackPath: turn.worktreePath,
              },
            );
            if (probe.kind === "verified") {
              verifiedSnapshot = Option.some(probe.workspace);
            }
          }
        }
      }
      const verifiedPath = Option.isSome(verifiedSnapshot)
        ? verifiedSnapshot.value.worktreePath
        : undefined;
      const workspaceMatchesVerified =
        Option.isSome(verifiedSnapshot) &&
        state.workspace !== undefined &&
        (yield* isStewardWorkspacePathMatch(
          state.workspace.worktreePath,
          verifiedSnapshot.value.worktreePath,
        )) &&
        (yield* isStewardWorkspacePathMatch(
          state.workspace.projectRoot,
          verifiedSnapshot.value.projectRoot,
        ));
      const outputPathMatches =
        output?.worktreePath === undefined ||
        (typeof output.worktreePath === "string" &&
          verifiedPath !== undefined &&
          (yield* isStewardWorkspacePathMatch(output.worktreePath.trim(), verifiedPath)));
      const needsStop = yield* store.steward.change(runId, (current) =>
        Effect.gen(function* () {
          if (current.epoch !== entry.epoch) return yield* invalid("Stale agent completion");
          const finishedAt = yield* Clock.currentTimeMillis;
          if (entry.development && current.development?.[entry.development]) {
            pauseDevelopmentClock(current.development[entry.development]!, finishedAt);
          }
          if (entry.audit) {
            delete current.audited;
            delete current.auditCandidate;
          }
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
          if (
            result.ending !== "completed" ||
            (owesOutput &&
              (entry.writer || entry.audit || entry.review || entry.readOnlyVerify) &&
              result.output === undefined)
          ) {
            current.epoch++;
            current.phase = "stopping";
            return current.epoch;
          }
          current.dispatches[key]!.finished = true;
          const hadWorkspace = current.workspace !== undefined;
          let boundNow = false;
          if (
            entry.writer &&
            !current.workspace &&
            Option.isSome(verifiedSnapshot) &&
            !current.abandoned.includes(verifiedSnapshot.value.worktreePath)
          ) {
            current.workspace = {
              worktreePath: verifiedSnapshot.value.worktreePath,
              branch: verifiedSnapshot.value.branch,
              cleanSha: verifiedSnapshot.value.sha,
              projectRoot: verifiedSnapshot.value.projectRoot,
            };
            boundNow = true;
          }
          const matchesCurrentWorkspace =
            current.workspace !== undefined &&
            (boundNow ||
              (workspaceMatchesVerified &&
                current.workspace.worktreePath === state.workspace?.worktreePath &&
                current.workspace.projectRoot === state.workspace?.projectRoot));
          if (
            !failed &&
            Option.isSome(verifiedSnapshot) &&
            verifiedSnapshot.value.clean &&
            matchesCurrentWorkspace &&
            current.workspace &&
            verifiedSnapshot.value.branch === current.workspace.branch &&
            !current.abandoned.includes(verifiedSnapshot.value.worktreePath) &&
            !current.abandoned.includes(current.workspace.worktreePath)
          ) {
            const sha = verifiedSnapshot.value.sha;
            if (
              entry.writer &&
              output.commitSha === sha &&
              output.workingTreeClean === true &&
              outputPathMatches &&
              (output.branch === undefined || output.branch === current.workspace.branch)
            ) {
              if (!hadWorkspace || current.workspace.cleanSha !== sha) {
                current.stalled = 0;
                delete current.openSafetyFindingIds;
                delete current.hostVerified;
              }
              current.workspace.cleanSha = sha;
              if (
                output.passed === true &&
                Array.isArray(output.scenarioChecks) &&
                output.scenarioChecks.length > 0
              ) {
                current.tested = sha;
              }
            }
            if (
              entry.readOnlyVerify &&
              output.passed === true &&
              (output.commitSha === undefined || output.commitSha === sha) &&
              (output.verifiedCommitSha === undefined || output.verifiedCommitSha === sha) &&
              (output.workingTreeClean === undefined || output.workingTreeClean === true) &&
              outputPathMatches &&
              (output.branch === undefined || output.branch === current.workspace.branch)
            ) {
              if (current.workspace.cleanSha !== sha) current.stalled = 0;
              current.workspace.cleanSha = sha;
              current.tested = sha;
            }
            if (entry.audit && output.reviewedCommitSha === sha && current.tested === sha) {
              const knownSafetyIds = new Set(current.knownSafetyFindingIds ?? []);
              const safetyGoalIds = new Set(
                current.hostVerified?.sha === sha
                  ? (current.hostVerified.openSafetyObligationIds ?? [])
                      .map((id) => id.trim())
                      .filter(Boolean)
                  : [],
              );
              const openSafetyIds = new Set(current.openSafetyFindingIds ?? []);
              const openedSafetyIdsThisRound = new Set<string>();
              const closedSafetyIdsThisRound = new Set<string>();
              if (Array.isArray(output.findings)) {
                // Pass 1: discover all safety finding IDs in this round before resolving open/closed conflicts.
                for (const item of output.findings) {
                  if (!isJsonRecord(item)) continue;
                  const id = typeof item.id === "string" ? item.id.trim() : "";
                  if (
                    isSafetyFindingRecord(item, knownSafetyIds, safetyGoalIds) &&
                    id !== "" &&
                    id !== UNIDENTIFIED_SAFETY_FINDING_ID
                  ) {
                    knownSafetyIds.add(id);
                  }
                }
                // Pass 2: evaluate every entry against the complete safety ID set (order-independent).
                for (const item of output.findings) {
                  if (!isJsonRecord(item)) {
                    openedSafetyIdsThisRound.add(UNIDENTIFIED_SAFETY_FINDING_ID);
                    continue;
                  }
                  const id = typeof item.id === "string" ? item.id.trim() : "";
                  const isSafety = isSafetyFindingRecord(item, knownSafetyIds, safetyGoalIds);
                  if (!isSafety) continue;
                  if (id === "" || id === UNIDENTIFIED_SAFETY_FINDING_ID) {
                    openedSafetyIdsThisRound.add(UNIDENTIFIED_SAFETY_FINDING_ID);
                    continue;
                  }
                  if (isClosedWithProof(item)) {
                    closedSafetyIdsThisRound.add(id);
                  } else {
                    openedSafetyIdsThisRound.add(id);
                  }
                }
              }
              // Same-round conflicting open/closed entries for the same ID always resolve to open.
              for (const id of closedSafetyIdsThisRound) {
                if (!openedSafetyIdsThisRound.has(id)) {
                  openSafetyIds.delete(id);
                }
              }
              for (const id of openedSafetyIdsThisRound) {
                openSafetyIds.add(id);
              }
              if (knownSafetyIds.size > 0) {
                current.knownSafetyFindingIds = [...knownSafetyIds];
              }
              if (openSafetyIds.size > 0) {
                current.openSafetyFindingIds = [...openSafetyIds];
              } else {
                delete current.openSafetyFindingIds;
              }
              const closedIds = Array.isArray(output.closedFindingIds)
                ? output.closedFindingIds
                    .map((id) => (typeof id === "string" ? id.trim() : ""))
                    .filter(Boolean)
                : [];
              const hasUnprovedSafetyClose = closedIds.some(
                (id) =>
                  knownSafetyIds.has(id) &&
                  (openedSafetyIdsThisRound.has(id) || !closedSafetyIdsThisRound.has(id)),
              );
              const anyOpenSafety =
                openSafetyIds.size > 0 ||
                hasUnprovedSafetyClose ||
                (Array.isArray(output.findings) &&
                  hasOpenSafetyFinding(output.findings, knownSafetyIds, safetyGoalIds));
              if (
                output.verdict === "approved" &&
                !anyOpenSafety &&
                hasNoBlockingFindings(output, knownSafetyIds, safetyGoalIds)
              ) {
                current.audited = sha;
              } else if (
                !Array.isArray(output.blockingFindings) &&
                Array.isArray(output.findings) &&
                (output.verdict === "approved" || output.verdict === "blocked")
              ) {
                current.auditCandidate = {
                  sha,
                  hasOpenSafety: anyOpenSafety,
                };
              }
            }
          }
          return undefined;
        }),
      );
      if (needsStop !== undefined) yield* settleStewardStop(store, agents, runId, needsStop);
      return true;
    }),
  );
});
