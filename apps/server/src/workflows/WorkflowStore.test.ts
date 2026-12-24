import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StewardControl } from "@t3tools/contracts/workflow";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunIndexesMigration from "../persistence/Migrations/114_WorkflowRunIndexes.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/133_WorkflowRunResultPreviews.ts";
import StewardMigration from "../persistence/Migrations/141_StewardControl.ts";
import WorkflowRunDefinitionDigestMigration from "../persistence/Migrations/154_WorkflowRunDefinitionDigest.ts";
import WorkflowRunsByWorkflowIndexMigration from "../persistence/Migrations/161_WorkflowRunsByWorkflowIndex.ts";
import WorkflowExpiryIndexesMigration from "../persistence/Migrations/162_WorkflowExpiryIndexes.ts";
import WorkflowRunsParentWaitIndexMigration from "../persistence/Migrations/165_WorkflowRunsParentWaitIndex.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  classifyStewardStep,
  developmentStep,
  finishSteward,
  settleStewardStop,
  startSteward,
} from "./StewardDispatch.ts";
import {
  activeDevelopmentElapsedMs,
  developmentRemainingCapMs,
  isSteward,
} from "./StewardStore.ts";
import { canSeal, recordHostVerifySteward, sealSteward } from "./steward.ts";
import { WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import { settleTurn } from "./workflowAgent.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

const sender = { answeredBy: "t3 CLI", answeredAt: "2026-01-01T00:00:00.000Z" };

const withStore = <A, E>(
  use: Effect.Effect<
    A,
    E,
    WorkflowStore.WorkflowStore | MilestoneHub.MilestoneHub | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-store-" });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    const migrated = Layer.effectDiscard(
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunIndexesMigration),
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
        Effect.andThen(WorkflowRunSubjectMigration),
        Effect.andThen(WorkflowOpenedRunReceiptsMigration),
        Effect.andThen(WorkflowRunTagIndexMigration),
        Effect.andThen(WorkflowRunResultPreviewsMigration),
        Effect.andThen(StewardMigration),
        Effect.andThen(WorkflowRunDefinitionDigestMigration),
        Effect.andThen(WorkflowRunsByWorkflowIndexMigration),
        Effect.andThen(WorkflowExpiryIndexesMigration),
        Effect.andThen(WorkflowRunsParentWaitIndexMigration),
      ),
    );
    return yield* Effect.provide(
      use,
      WorkflowStore.layer.pipe(
        Layer.provideMerge(Layer.merge(migrated, MilestoneHub.layer)),
        Layer.provideMerge(database),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect(
  "development reviews persist the shared deadline across watches and cap each requirement at two hours",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const runId = "development";
        const step = "build/implement/1";
        const turn = { threadId: "coder", turnId: "original" };
        const minute = 60_000;
        const startedAt = yield* Clock.currentTimeMillis;
        const reviews: number[] = [];
        const stops: number[] = [];
        let activity: "progress" | "background" | undefined = "progress";
        yield* store.runStarted({
          runId,
          workflow: "chief-steward",
          version: 3,
          engineTag: "chief-steward@3",
          idempotencyKey: runId,
          input: { project: "demo" },
        });
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            state.dispatches[step] = {
              model: { instanceId: "codex", model: "gpt-6.3-astra" },
              identity: "gpt-6.3-astra",
              epoch: state.epoch,
              writer: true,
              audit: false,
              turn,
            };
            state.development = {
              [step]: { startedAt, deadline: startedAt + 45 * minute, adaptive: true },
            };
          }),
        );
        const watch = Effect.fnUntraced(function* (name: string) {
          const started = yield* Deferred.make<void>();
          const agents = WorkflowAgents.of({
            start: () => Effect.die("unexpected launch"),
            result: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
            stewardProgress: () =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                reviews.push((now - startedAt) / minute);
                return activity;
              }),
            interrupt: () =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                stops.push((now - startedAt) / minute);
                return "stopped" as const;
              }),
          });
          const fiber = yield* settleTurn(
            {
              agent: {
                step: name,
                development: developmentStep(name),
                turn,
                startedAt,
                timeoutMs: 45 * minute,
                owesOutput: true,
                onFailure: "return",
              },
            },
            { store, runId },
          ).pipe(Effect.provideService(WorkflowAgents, agents), Effect.forkChild);
          yield* Deferred.await(started);
          return fiber;
        });
        const first = yield* watch(step);
        yield* TestClock.adjust("50 minutes");
        assert.deepStrictEqual(reviews, [45]);
        assert.isEmpty(stops);
        yield* Fiber.interrupt(first);
        const saved = (yield* store.steward.read(runId)).development![step]!;
        assert.strictEqual(saved.deadline, startedAt + 60 * minute);
        const resumed = yield* watch(`${step}/retry/1`);
        yield* TestClock.adjust("69 minutes");
        assert.deepStrictEqual(reviews, [45, 60, 75, 90, 105]);
        assert.isEmpty(stops);
        yield* TestClock.adjust("1 minute");
        const end = yield* Fiber.join(resumed);
        assert.deepStrictEqual(stops, [120]);
        assert.include("result" in end ? end.result.detail : "", "STEWARD_DEVELOPMENT_LIMIT");
        const part = `${step}/part/1`;
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            state.development![part] = {
              startedAt: startedAt + 120 * minute,
              deadline: startedAt + 165 * minute,
              adaptive: true,
            };
          }),
        );
        activity = "background";
        const split = yield* watch(part);
        yield* TestClock.adjust("50 minutes");
        const stalled = yield* Fiber.join(split);
        assert.deepStrictEqual(stops, [120, 170]);
        assert.notInclude(
          "result" in stalled ? stalled.result.detail : "",
          "STEWARD_DEVELOPMENT_LIMIT",
        );
        assert.strictEqual((yield* store.steward.read(runId)).spent, 0);
        assert.isUndefined(developmentStep("build/spec-audit/1"));
        assert.isUndefined(developmentStep("development-review/build/implement/1/1"));
        assert.strictEqual(
          developmentStep("build/runtime-verify/1/0/part/4/retry/1"),
          "build/runtime-verify/1/0/part/4",
        );
      }),
    ),
);

it.live(
  "steward fences late writers, rechecks consent and seals only a fully drained Git snapshot",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "steward-" }));
      const project = path.join(home, "repo");
      const old = path.join(home, "old");
      yield* fs.makeDirectory(project);
      const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
        const result = yield* runner.run({ cwd, command: "git", args });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* git(project, "init", "-b", "main");
      yield* git(
        project,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      const sha = yield* git(project, "rev-parse", "HEAD");
      yield* git(project, "worktree", "add", "-b", "original", old, sha);
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          const { steward } = store;
          const runId = "control";
          const workflow = "chief-steward";
          yield* store.runStarted({
            runId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: runId,
            input: { project },
          });
          const model = { instanceId: "codex", model: "gpt-6.3-astra" };
          const launches: string[] = [];
          const agents: WorkflowAgents["Service"] = {
            stewardContext: () =>
              Effect.succeed({
                projectRoot: project,
                fallback: model,
                providers: [
                  {
                    instanceId: ProviderInstanceId.make(model.instanceId),
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    version: "1",
                    status: "ready",
                    auth: { status: "authenticated" },
                    checkedAt: "2026-12-12T00:00:00.000Z",
                    models: [
                      {
                        slug: model.model,
                        name: model.model,
                        isCustom: false,
                        capabilities: null,
                      },
                    ],
                    slashCommands: [],
                    skills: [],
                  },
                ],
              }),
            start: (input) =>
              Effect.sync(() => {
                const strategy = input.launch?.workspace;
                const worktreePath =
                  strategy?.type === "existing_worktree" ? strategy.worktreePath : old;
                launches.push(worktreePath);
                return { threadId: input.key, turnId: input.key, worktreePath };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.fail(new WorkflowAgentError({ reason: "exit unconfirmed" })),
          };
          const start = (step: string) =>
            startSteward(store, agents, {
              key: step,
              origin: { runId, workflow, step },
              project,
              title: step,
              prompt: step,
              outputSchema: undefined,
              model,
              environment: undefined,
              thread: undefined,
              launch: { workspace: { type: "worktree", baseRef: sha } },
            });
          const control = (action: StewardControl["action"], epoch: number) =>
            steward.receive(
              { runId, messageId: `${action}-${epoch}`, control: { action, epoch }, value: null },
              "device",
            );
          const first = yield* start("build/implement/1");
          assert.isTrue(yield* Effect.isFailure(start("build/implement/2")));
          yield* fs.writeFileString(path.join(old, "pending"), "uncommitted").pipe(Effect.orDie);
          yield* finishSteward(store, agents, runId, first.turnId, first, {
            ending: "stopped",
            detail: "timeout",
            reply: "",
          });
          const forked = yield* steward.read(runId);
          const worktreePath = forked.workspace!.worktreePath;
          assert.notStrictEqual(worktreePath, old);
          assert.deepStrictEqual(forked.abandoned, [old]);
          yield* fs.writeFileString(path.join(old, "late"), "late write").pipe(Effect.orDie);
          const success = {
            ending: "completed" as const,
            detail: "",
            reply: "",
            output: {
              commitSha: sha,
              workingTreeClean: true,
              passed: true,
              scenarioChecks: [{ label: "unit", passed: true }],
            },
          };
          assert.isFalse(yield* finishSteward(store, agents, runId, first.turnId, first, success));
          assert.isUndefined((yield* steward.read(runId)).tested);
          assert.strictEqual((yield* control("pause", 2)).state.phase, "paused");
          assert.strictEqual((yield* control("pause", 2)).delivery, "already_delivered");
          assert.isTrue(yield* Effect.isFailure(start("build/implement/2")));
          assert.strictEqual((yield* control("return_continue", 3)).state.mode, "continue");
          assert.strictEqual((yield* control("takeover", 4)).state.phase, "takeover");
          assert.strictEqual((yield* control("return_verify", 5)).state.mode, "verify");
          assert.isTrue(yield* Effect.isFailure(control("pause", 4)));
          assert.isTrue(yield* Effect.isFailure(start("build/implement/2")));
          const verify = yield* start("build/runtime-verify/1/0");
          yield* finishSteward(store, agents, runId, verify.turnId, verify, {
            ...success,
            output: {
              ...success.output,
              scenarioChecks: [{ label: "unit", passed: false }],
            },
          });
          assert.isUndefined((yield* steward.read(runId)).tested);
          const retry = yield* start("build/runtime-verify/1/1/retry/1");
          assert.deepStrictEqual(yield* start(retry.turnId), retry);
          assert.strictEqual((yield* steward.read(runId)).spent, 1);
          yield* finishSteward(store, agents, runId, retry.turnId, retry, success);
          assert.strictEqual((yield* steward.read(runId)).tested, sha);
          const auditStep = "build/spec-audit/1";
          assert.isTrue(yield* Effect.isFailure(start(auditStep)));
          assert.strictEqual((yield* steward.read(runId)).phase, "consent");
          yield* control("pause", 7);
          assert.strictEqual((yield* control("return_continue", 8)).state.phase, "consent");
          assert.isTrue(yield* Effect.isFailure(start(auditStep)));
          yield* control("consent", 9);
          const audit = yield* start(auditStep);
          yield* finishSteward(store, agents, runId, audit.turnId, audit, {
            ...success,
            output: { reviewedCommitSha: sha, verdict: "approved", blockingFindings: [] },
          });
          assert.deepStrictEqual(launches, [old, worktreePath, worktreePath, worktreePath]);
          assert.isTrue((yield* steward.read(runId)).degraded);
          const message = (messageId: string, text = messageId) =>
            steward.receive({ runId, messageId, value: { text } }, "mobile");
          const request = {
            op: "seal" as const,
            sha,
            runtimeSha: sha,
            auditSha: sha,
            worktreePath,
          };
          const racing: typeof store = {
            ...store,
            steward: {
              ...steward,
              change: (id, update) =>
                steward.change(id, update).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if ((yield* steward.read(id)).phase !== "signing") return;
                      for (const key of ["one", "two", "three"]) yield* message(key);
                    }),
                  ),
                ),
            },
          };
          assert.isFalse(yield* sealSteward(racing, runId, request));
          assert.strictEqual((yield* message("two")).delivery, "already_delivered");
          assert.isTrue(yield* Effect.isFailure(message("two", "conflict")));
          const batch = yield* steward.drain(runId, "late");
          assert.deepStrictEqual(
            batch.map((item) => item.messageId),
            ["one", "two", "three"],
          );
          yield* message("four");
          assert.deepStrictEqual(yield* steward.drain(runId, "late"), batch);
          assert.isFalse(yield* sealSteward(store, runId, request));
          assert.deepStrictEqual(
            (yield* steward.drain(runId, "last")).map((item) => item.messageId),
            ["four"],
          );
          assert.isTrue(yield* sealSteward(store, runId, request));
          assert.isTrue(yield* Effect.isFailure(message("after")));
          const final = yield* steward.read(runId);
          assert.deepStrictEqual(
            [final.phase, final.lastConsumedSeq, final.maxReceivedSeq],
            ["delivered", 4, 4],
          );
          const missingId = "missing-receipt";
          yield* store.runStarted({
            runId: missingId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: missingId,
            input: { project },
          });
          const missingTurn = { threadId: "late-writer", turnId: "quiet-ended", worktreePath };
          yield* steward.change(missingId, (state) =>
            Effect.sync(() => {
              state.workspace = final.workspace!;
              state.dispatches.writer = {
                epoch: state.epoch,
                identity: model.model,
                model,
                writer: true,
                audit: false,
                turn: missingTurn,
              };
            }),
          );
          yield* finishSteward(store, agents, missingId, "writer", missingTurn, {
            ending: "completed",
            reply: "",
            detail: "",
          });
          const fenced = yield* steward.read(missingId);
          assert.include(fenced.abandoned, worktreePath);
          assert.notStrictEqual(fenced.workspace?.worktreePath, worktreePath);
          assert.isTrue(fenced.dispatches.writer?.finished);
          assert.strictEqual(fenced.spent, 0);
          assert.isFalse(
            yield* finishSteward(store, agents, missingId, "writer", missingTurn, success),
          );
          const expiredAt = yield* Clock.currentTimeMillis;
          const base = "build/implement/1";
          yield* steward.change(missingId, (state) =>
            Effect.sync(() => {
              state.development = {
                [base]: { startedAt: expiredAt - 7_200_000, deadline: expiredAt, adaptive: true },
              };
            }),
          );
          const attempts: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
          const dispatch = (step: string) =>
            startSteward(
              store,
              {
                ...agents,
                start: (input) => {
                  attempts.push(input);
                  return agents.start(input);
                },
              },
              {
                key: step,
                origin: { runId: missingId, workflow, step },
                project,
                title: step,
                prompt: step,
                outputSchema: undefined,
                model,
                environment: undefined,
                thread: undefined,
                launch: { workspace: { type: "existing_worktree", worktreePath: old } },
              },
              undefined,
              45 * 60_000,
            );
          const expired = yield* Effect.flip(dispatch(`${base}/retry/1`));
          assert.include(expired.message, "STEWARD_DEVELOPMENT_LIMIT");
          assert.isEmpty(attempts);
          assert.strictEqual((yield* steward.read(missingId)).spent, 0);
          const review = yield* dispatch(`development-review/${base}/1`);
          assert.strictEqual(attempts[0]?.launch?.interactionMode, "plan");
          assert.strictEqual(review.worktreePath, fenced.workspace?.worktreePath);
          const part = `${base}/part/1`;
          assert.isTrue(yield* Effect.isFailure(dispatch(part)));
          yield* finishSteward(store, agents, missingId, review.turnId, review, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { decision: "split" },
          });
          const segment = yield* dispatch(part);
          assert.strictEqual(segment.worktreePath, review.worktreePath);
          const segmentTime = (yield* steward.read(missingId)).development![part]!;
          assert.isAtLeast(segmentTime.startedAt, expiredAt);
          assert.strictEqual(segmentTime.deadline - segmentTime.startedAt, 45 * 60_000);
        }),
      );
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.live(
  "steward backfills deferred worktree binding, recovers legacy records on resume, and keeps pre-dispatch rejections clean",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-bind-" }),
      );
      const project = path.join(home, "repo");
      yield* fs.makeDirectory(project);
      const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
        const result = yield* runner.run({
          cwd,
          command: "git",
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
        });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* git(project, "init", "-b", "main");
      yield* git(project, "commit", "--allow-empty", "-m", "base");
      const baseSha = yield* git(project, "rev-parse", "HEAD");

      const coderModel = { instanceId: "codex", model: "gpt-6.3-astra" };
      const neonModel = { instanceId: "codex", model: "gpt-6.1-terra" };
      const auditModel = { instanceId: "codex", model: "gpt-6.2-sol" };
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-14T00:00:00.000Z",
          models: [coderModel, neonModel, auditModel].map((entry) => ({
            slug: entry.model,
            name: entry.model,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: [],
          skills: [],
        },
      ];

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          const { steward } = store;
          const workflow = "chief-steward";

          const deferredRunId = "deferred-handoff";
          const deferredWt = path.join(home, "wt-deferred");
          const deferredBranch = "chief-steward/deferred";
          yield* store.runStarted({
            runId: deferredRunId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: deferredRunId,
            input: { project },
          });
          let asyncBound = false;
          const deferredStarts: Array<{
            readonly step: string;
            readonly model?: string | undefined;
            readonly strategy?: string | undefined;
            readonly worktreePath?: string | undefined;
          }> = [];
          const deferredAgents: WorkflowAgents["Service"] = {
            stewardContext: (_proj, thread) =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
                ...(thread
                  ? {
                      threadModel: thread.includes("retry") ? neonModel : coderModel,
                      threadPath: asyncBound ? deferredWt : null,
                      threadBranch: asyncBound ? deferredBranch : null,
                      threadRunId: deferredRunId,
                      threadActive: false,
                    }
                  : {}),
              }),
            start: (input) =>
              Effect.sync(() => {
                const strategy = input.launch?.workspace;
                deferredStarts.push({
                  step: input.origin.step,
                  model: input.model?.model,
                  strategy: strategy?.type,
                  ...(strategy?.type === "existing_worktree"
                    ? { worktreePath: strategy.worktreePath }
                    : {}),
                });
                return {
                  threadId: `thread-${input.origin.step}`,
                  turnId: `turn-${input.origin.step}`,
                  ...(strategy?.type === "existing_worktree"
                    ? { worktreePath: strategy.worktreePath }
                    : {}),
                };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("ended"),
          };

          const firstTurn = yield* startSteward(store, deferredAgents, {
            key: `${deferredRunId}/build/implement-verify/1/0`,
            origin: { runId: deferredRunId, workflow, step: "build/implement-verify/1" },
            project,
            title: "build 1",
            prompt: "implement",
            outputSchema: undefined,
            model: coderModel,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: { type: "worktree", baseRef: baseSha, branch: deferredBranch },
            },
          });
          assert.isUndefined(firstTurn.worktreePath);
          assert.isUndefined((yield* steward.read(deferredRunId)).workspace);

          yield* git(project, "worktree", "add", "-b", deferredBranch, deferredWt, baseSha);
          asyncBound = true;
          yield* fs
            .writeFileString(path.join(deferredWt, "note.txt"), "fixed\n")
            .pipe(Effect.orDie);
          yield* git(deferredWt, "add", "note.txt");
          yield* git(deferredWt, "commit", "-m", "writer commit");
          const writerSha = yield* git(deferredWt, "rev-parse", "HEAD");

          assert.isTrue(
            yield* finishSteward(
              store,
              deferredAgents,
              deferredRunId,
              `${deferredRunId}/build/implement-verify/1/0`,
              firstTurn,
              { ending: "completed", detail: "", reply: "" },
            ),
          );
          const afterFirst = yield* steward.read(deferredRunId);
          assert.deepStrictEqual(afterFirst.workspace, {
            worktreePath: deferredWt,
            branch: deferredBranch,
            cleanSha: writerSha,
            projectRoot: project,
          });
          assert.isUndefined(afterFirst.tested);

          const retryTurn = yield* startSteward(store, deferredAgents, {
            key: `${deferredRunId}/build/implement-verify/1/retry/1/0`,
            origin: { runId: deferredRunId, workflow, step: "build/implement-verify/1/retry/1" },
            project,
            title: "retry 1",
            prompt: "verify and submit",
            outputSchema: undefined,
            model: neonModel,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: {
                type: "existing_worktree",
                worktreePath: deferredWt,
                branch: deferredBranch,
              },
            },
          });
          assert.strictEqual(yield* git(deferredWt, "rev-parse", "HEAD"), writerSha);
          assert.strictEqual((yield* steward.read(deferredRunId)).spent, 1);
          assert.isTrue(
            yield* finishSteward(
              store,
              deferredAgents,
              deferredRunId,
              `${deferredRunId}/build/implement-verify/1/retry/1/0`,
              retryTurn,
              {
                ending: "completed",
                detail: "",
                reply: "",
                output: {
                  worktreePath: deferredWt,
                  branch: deferredBranch,
                  commitSha: writerSha,
                  workingTreeClean: true,
                  passed: true,
                  scenarioChecks: [{ label: "unit", passed: true }],
                },
              },
            ),
          );
          assert.strictEqual((yield* steward.read(deferredRunId)).tested, writerSha);

          const auditTurn = yield* startSteward(store, deferredAgents, {
            key: `${deferredRunId}/build/spec-audit/1/0`,
            origin: { runId: deferredRunId, workflow, step: "build/spec-audit/1" },
            project,
            title: "audit 1",
            prompt: "audit",
            outputSchema: undefined,
            model: auditModel,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: {
                type: "existing_worktree",
                worktreePath: deferredWt,
                branch: deferredBranch,
              },
            },
          });
          assert.isTrue(
            yield* finishSteward(
              store,
              deferredAgents,
              deferredRunId,
              `${deferredRunId}/build/spec-audit/1/0`,
              auditTurn,
              {
                ending: "completed",
                detail: "",
                reply: "",
                output: {
                  reviewedCommitSha: writerSha,
                  verdict: "approved",
                  blockingFindings: [],
                },
              },
            ),
          );
          assert.isTrue(
            yield* sealSteward(store, deferredRunId, {
              op: "seal",
              sha: writerSha,
              runtimeSha: writerSha,
              auditSha: writerSha,
              worktreePath: deferredWt,
            }),
          );
          assert.strictEqual((yield* steward.read(deferredRunId)).phase, "delivered");
          assert.deepStrictEqual(
            deferredStarts.map((item) => [item.step, item.model, item.strategy]),
            [
              ["build/implement-verify/1", coderModel.model, "worktree"],
              ["build/implement-verify/1/retry/1", neonModel.model, "existing_worktree"],
              ["build/spec-audit/1", auditModel.model, "existing_worktree"],
            ],
          );

          const legacyRunId = "legacy-paused";
          const legacyWt = path.join(home, "wt-legacy");
          const legacyBranch = "chief-steward/legacy";
          yield* git(project, "worktree", "add", "-b", legacyBranch, legacyWt, baseSha);
          yield* fs.writeFileString(path.join(legacyWt, "legacy.txt"), "kept\n").pipe(Effect.orDie);
          yield* git(legacyWt, "add", "legacy.txt");
          yield* git(legacyWt, "commit", "-m", "legacy commit");
          const legacySha = yield* git(legacyWt, "rev-parse", "HEAD");
          yield* store.runStarted({
            runId: legacyRunId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: legacyRunId,
            input: { project },
          });
          const legacyRetryKey = `${legacyRunId}/build/implement-verify/1/retry/1/0`;
          yield* steward.change(legacyRunId, (state) =>
            Effect.sync(() => {
              state.spent = 1;
              state.retries["build/implement-verify/1"] = 1;
              state.writers.push(coderModel.model, neonModel.model);
              state.dispatches[`${legacyRunId}/build/implement-verify/1/0`] = {
                epoch: 1,
                identity: coderModel.model,
                model: coderModel,
                writer: true,
                audit: false,
                turn: { threadId: "legacy-thread-1", turnId: "legacy-turn-1" },
                finished: true,
              };
              state.dispatches[legacyRetryKey] = {
                epoch: 1,
                identity: neonModel.model,
                model: neonModel,
                writer: true,
                audit: false,
              };
            }),
          );
          let legacyLaunched = 0;
          const legacyAgents: WorkflowAgents["Service"] = {
            stewardContext: (_proj, thread) =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
                ...(thread === "legacy-thread-1"
                  ? {
                      threadModel: coderModel,
                      threadPath: legacyWt,
                      threadBranch: legacyBranch,
                      threadRunId: legacyRunId,
                      threadActive: false,
                    }
                  : {}),
              }),
            start: (input) =>
              Effect.sync(() => {
                legacyLaunched += 1;
                const strategy = input.launch?.workspace;
                assert.strictEqual(strategy?.type, "existing_worktree");
                if (strategy?.type === "existing_worktree") {
                  assert.strictEqual(strategy.worktreePath, legacyWt);
                  assert.strictEqual(strategy.branch, legacyBranch);
                }
                return {
                  threadId: "legacy-thread-2",
                  turnId: "legacy-turn-2",
                  worktreePath: legacyWt,
                };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("ended"),
          };
          const recoveredTurn = yield* startSteward(store, legacyAgents, {
            key: legacyRetryKey,
            origin: { runId: legacyRunId, workflow, step: "build/implement-verify/1/retry/1" },
            project,
            title: "resume legacy",
            prompt: "continue",
            outputSchema: undefined,
            model: neonModel,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: {
                type: "existing_worktree",
                worktreePath: legacyWt,
                branch: legacyBranch,
              },
            },
          });
          assert.strictEqual(legacyLaunched, 1);
          assert.strictEqual(recoveredTurn.threadId, "legacy-thread-2");
          const afterLegacy = yield* steward.read(legacyRunId);
          assert.strictEqual(afterLegacy.spent, 1);
          assert.strictEqual(afterLegacy.workspace?.worktreePath, legacyWt);
          assert.strictEqual(afterLegacy.workspace?.cleanSha, legacySha);
          assert.strictEqual(yield* git(legacyWt, "rev-parse", "HEAD"), legacySha);

          const dirtyRunId = "legacy-dirty-continue";
          const dirtyWt = path.join(home, "wt-dirty");
          const dirtyBranch = "chief-steward/dirty";
          yield* git(project, "worktree", "add", "-b", dirtyBranch, dirtyWt, baseSha);
          yield* fs
            .writeFileString(path.join(dirtyWt, "wip.txt"), "uncommitted progress\n")
            .pipe(Effect.orDie);
          yield* store.runStarted({
            runId: dirtyRunId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: dirtyRunId,
            input: { project },
          });
          yield* steward.change(dirtyRunId, (state) =>
            Effect.sync(() => {
              state.writers.push(coderModel.model);
              state.dispatches[`${dirtyRunId}/build/implement-verify/1/0`] = {
                epoch: 1,
                identity: coderModel.model,
                model: coderModel,
                writer: true,
                audit: false,
                turn: { threadId: "dirty-thread-1", turnId: "dirty-turn-1" },
                finished: true,
              };
            }),
          );
          let continuedSameThread: string | undefined;
          const dirtyAgents: WorkflowAgents["Service"] = {
            stewardContext: (_proj, thread) =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
                ...(thread === "dirty-thread-1"
                  ? {
                      threadModel: coderModel,
                      threadPath: dirtyWt,
                      threadBranch: dirtyBranch,
                      threadRunId: dirtyRunId,
                      threadActive: false,
                    }
                  : {}),
              }),
            start: (input) =>
              Effect.sync(() => {
                continuedSameThread = input.thread;
                assert.isUndefined(input.launch);
                return {
                  threadId: "dirty-thread-1",
                  turnId: "dirty-turn-2",
                  worktreePath: dirtyWt,
                };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("ended"),
          };
          yield* startSteward(store, dirtyAgents, {
            key: `${dirtyRunId}/build/implement-verify/1/retry/1/0`,
            origin: { runId: dirtyRunId, workflow, step: "build/implement-verify/1/retry/1" },
            project,
            title: "retry same",
            prompt: "finish uncommitted work",
            outputSchema: undefined,
            model: coderModel,
            environment: undefined,
            thread: "dirty-thread-1",
            launch: undefined,
          });
          assert.strictEqual(continuedSameThread, "dirty-thread-1");
          assert.strictEqual((yield* steward.read(dirtyRunId)).workspace?.worktreePath, dirtyWt);
          assert.strictEqual(
            yield* fs.readFileString(path.join(dirtyWt, "wip.txt")).pipe(Effect.orDie),
            "uncommitted progress\n",
          );

          const guardRunId = "guard-clean-reject";
          const rogueWt = path.join(home, "wt-rogue");
          const rogueBranch = "chief-steward/rogue";
          yield* git(project, "worktree", "add", "-b", rogueBranch, rogueWt, baseSha);
          yield* store.runStarted({
            runId: guardRunId,
            workflow,
            version: 3,
            engineTag: "chief-steward@3",
            idempotencyKey: guardRunId,
            input: { project },
          });
          let guardStarts = 0;
          let probeOverride: {
            threadPath?: string | null;
            threadBranch?: string | null;
            threadRunId?: string | null;
            threadActive?: boolean;
          } = {
            threadPath: rogueWt,
            threadBranch: rogueBranch,
            threadRunId: guardRunId,
            threadActive: false,
          };
          let failStartAfterReserve = false;
          const guardAgents: WorkflowAgents["Service"] = {
            stewardContext: (_proj, thread) =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
                ...(thread ? { threadModel: coderModel, ...probeOverride } : {}),
              }),
            start: () =>
              failStartAfterReserve
                ? Effect.fail(new WorkflowAgentError({ reason: "provider RPC dropped" }))
                : Effect.sync(() => {
                    guardStarts += 1;
                    return { threadId: "guard-started", turnId: "guard-turn" };
                  }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("ended"),
          };

          const noOwnerErr = yield* Effect.flip(
            startSteward(store, guardAgents, {
              key: `${guardRunId}/build/implement-verify/1/retry/1/0`,
              origin: { runId: guardRunId, workflow, step: "build/implement-verify/1/retry/1" },
              project,
              title: "forged",
              prompt: "forged",
              outputSchema: undefined,
              model: neonModel,
              environment: undefined,
              thread: undefined,
              launch: {
                workspace: {
                  type: "existing_worktree",
                  worktreePath: rogueWt,
                  branch: rogueBranch,
                },
              },
            }),
          );
          assert.strictEqual(noOwnerErr.message, "Refusing an unverified workspace");
          assert.strictEqual(guardStarts, 0);
          const cleanAfterNoOwner = yield* steward.read(guardRunId);
          assert.strictEqual(cleanAfterNoOwner.spent, 0);
          assert.deepStrictEqual(cleanAfterNoOwner.retries, {});
          assert.deepStrictEqual(cleanAfterNoOwner.writers, []);
          assert.deepStrictEqual(cleanAfterNoOwner.dispatches, {});
          assert.strictEqual(cleanAfterNoOwner.phase, "running");

          yield* steward.change(guardRunId, (state) =>
            Effect.sync(() => {
              state.writers.push(coderModel.model);
              state.dispatches[`${guardRunId}/build/implement-verify/1/0`] = {
                epoch: 1,
                identity: coderModel.model,
                model: coderModel,
                writer: true,
                audit: false,
                turn: { threadId: "guard-t1", turnId: "guard-r1" },
                finished: true,
              };
            }),
          );

          const assertCleanRefusal = (
            label: string,
            launchWorkspace: {
              readonly type: "existing_worktree";
              readonly worktreePath: string;
              readonly branch: string;
            },
          ) =>
            Effect.gen(function* () {
              const err = yield* Effect.flip(
                startSteward(store, guardAgents, {
                  key: `${guardRunId}/build/implement-verify/1/retry/1/${label}`,
                  origin: { runId: guardRunId, workflow, step: "build/implement-verify/1/retry/1" },
                  project,
                  title: label,
                  prompt: label,
                  outputSchema: undefined,
                  model: neonModel,
                  environment: undefined,
                  thread: undefined,
                  launch: { workspace: launchWorkspace },
                }),
              );
              assert.strictEqual(err.message, "Refusing an unverified workspace", label);
              assert.strictEqual(guardStarts, 0, label);
              const s = yield* steward.read(guardRunId);
              assert.strictEqual(s.spent, 0, label);
              assert.deepStrictEqual(s.writers, [coderModel.model], label);
              assert.isUndefined(
                s.dispatches[`${guardRunId}/build/implement-verify/1/retry/1/${label}`],
                label,
              );
              assert.isUndefined(s.workspace, label);
            });

          probeOverride = {
            threadPath: rogueWt,
            threadBranch: rogueBranch,
            threadRunId: "other-run",
            threadActive: false,
          };
          yield* assertCleanRefusal("foreign-run", {
            type: "existing_worktree",
            worktreePath: rogueWt,
            branch: rogueBranch,
          });

          probeOverride = {
            threadPath: rogueWt,
            threadBranch: rogueBranch,
            threadRunId: guardRunId,
            threadActive: true,
          };
          yield* assertCleanRefusal("still-active", {
            type: "existing_worktree",
            worktreePath: rogueWt,
            branch: rogueBranch,
          });

          probeOverride = {
            threadPath: rogueWt,
            threadBranch: rogueBranch,
            threadRunId: guardRunId,
            threadActive: false,
          };
          yield* assertCleanRefusal("mismatched-path", {
            type: "existing_worktree",
            worktreePath: legacyWt,
            branch: legacyBranch,
          });
          yield* assertCleanRefusal("mismatched-branch", {
            type: "existing_worktree",
            worktreePath: rogueWt,
            branch: "chief-steward/wrong-branch",
          });

          probeOverride = {
            threadPath: project,
            threadBranch: "main",
            threadRunId: guardRunId,
            threadActive: false,
          };
          yield* assertCleanRefusal("main-checkout", {
            type: "existing_worktree",
            worktreePath: project,
            branch: "main",
          });

          const rogueLink = path.join(home, "wt-rogue-link");
          yield* fs.symlink(rogueWt, rogueLink);
          yield* steward.change(guardRunId, (state) =>
            Effect.sync(() => {
              state.abandoned.push(rogueWt);
            }),
          );
          probeOverride = {
            threadPath: rogueLink,
            threadBranch: rogueBranch,
            threadRunId: guardRunId,
            threadActive: false,
          };
          yield* assertCleanRefusal("abandoned-symlink", {
            type: "existing_worktree",
            worktreePath: rogueLink,
            branch: rogueBranch,
          });

          yield* steward.change(guardRunId, (state) =>
            Effect.sync(() => {
              state.abandoned = [];
            }),
          );
          probeOverride = {
            threadPath: rogueWt,
            threadBranch: rogueBranch,
            threadRunId: guardRunId,
            threadActive: false,
          };
          failStartAfterReserve = true;
          const postLaunchErr = yield* Effect.flip(
            startSteward(store, guardAgents, {
              key: `${guardRunId}/build/implement-verify/1/retry/1/post-launch`,
              origin: { runId: guardRunId, workflow, step: "build/implement-verify/1/retry/1" },
              project,
              title: "post-launch",
              prompt: "post-launch",
              outputSchema: undefined,
              model: neonModel,
              environment: undefined,
              thread: undefined,
              launch: {
                workspace: {
                  type: "existing_worktree",
                  worktreePath: rogueWt,
                  branch: rogueBranch,
                },
              },
            }),
          );
          assert.strictEqual(postLaunchErr.message, "provider RPC dropped");
          const afterPostLaunch = yield* steward.read(guardRunId);
          assert.strictEqual(afterPostLaunch.phase, "awaiting_human");
          assert.match(afterPostLaunch.reason ?? "", /Launch outcome unknown/);
          assert.strictEqual(afterPostLaunch.spent, 1);
          assert.include(afterPostLaunch.writers, neonModel.model);

          for (const confirmed of [true, false]) {
            const stopRunId = confirmed ? "stop-confirmed" : "stop-unconfirmed";
            const stopWt = path.join(home, `wt-${stopRunId}`);
            const stopBranch = `chief-steward/${stopRunId}`;
            yield* git(project, "worktree", "add", "-b", stopBranch, stopWt, baseSha);
            yield* store.runStarted({
              runId: stopRunId,
              workflow,
              version: 3,
              engineTag: "chief-steward@3",
              idempotencyKey: stopRunId,
              input: { project },
            });
            const stopAgents: WorkflowAgents["Service"] = {
              stewardContext: (_proj, thread) =>
                Effect.succeed({
                  projectRoot: project,
                  fallback: coderModel,
                  providers,
                  ...(thread
                    ? {
                        threadModel: coderModel,
                        threadPath: stopWt,
                        threadBranch: stopBranch,
                        threadRunId: stopRunId,
                        threadActive: !confirmed,
                      }
                    : {}),
                }),
              start: () =>
                Effect.succeed({ threadId: `${stopRunId}-t1`, turnId: `${stopRunId}-r1` }),
              result: () => Effect.never,
              interrupt: () =>
                confirmed
                  ? Effect.succeed("stopped")
                  : Effect.fail(new WorkflowAgentError({ reason: "still writing" })),
            };
            yield* steward.change(stopRunId, (state) =>
              Effect.sync(() => {
                state.writers.push(coderModel.model);
                state.dispatches[`${stopRunId}/build/implement-verify/1/0`] = {
                  epoch: 1,
                  identity: coderModel.model,
                  model: coderModel,
                  writer: true,
                  audit: false,
                  turn: { threadId: `${stopRunId}-t1`, turnId: `${stopRunId}-r1` },
                };
              }),
            );
            const paused = yield* steward.receive(
              {
                runId: stopRunId,
                messageId: "pause-1",
                control: { action: "pause", epoch: 1 },
                value: null,
              },
              "device",
            );
            assert.strictEqual(paused.state.phase, "stopping");
            const settled = yield* settleStewardStop(
              store,
              stopAgents,
              stopRunId,
              paused.state.epoch,
            );
            if (confirmed) {
              assert.strictEqual(settled.phase, "paused");
              assert.strictEqual(settled.workspace?.worktreePath, stopWt);
              const returned = yield* steward.receive(
                {
                  runId: stopRunId,
                  messageId: "verify-1",
                  control: { action: "return_verify", epoch: settled.epoch },
                  value: null,
                },
                "device",
              );
              assert.strictEqual(returned.state.mode, "verify");
            } else {
              assert.strictEqual(settled.phase, "awaiting_human");
              assert.include(settled.abandoned, stopWt);
              assert.isUndefined(settled.workspace);
              assert.isTrue(
                yield* Effect.isFailure(
                  steward.receive(
                    {
                      runId: stopRunId,
                      messageId: "continue-blocked",
                      control: { action: "return_continue", epoch: settled.epoch },
                      value: null,
                    },
                    "device",
                  ),
                ),
              );
            }
          }
        }),
      );
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.effect("a run still waits while one of the things it started side by side is out", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "duo",
        version: 1,
        engineTag: "duo@1",
        idempotencyKey: "k",
        input: {},
      });
      // Started again under its key: nothing changed, so nobody is told.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          yield* store.runStarted({
            runId: "r1",
            workflow: "duo",
            version: 1,
            engineTag: "duo@1",
            idempotencyKey: "k",
            input: {},
          });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      const now = Effect.map(store.run("r1"), (run) => [run?.status, run?.detail]);
      yield* store.stepStarted("r1", "left", "agent");
      yield* store.stepStarted("r1", "right", "agent");
      yield* store.stepStarted("r1", "approve", "ask");
      yield* store.runStatus("r1", "waiting", "agent left");

      yield* store.stepEnded("r1", "left", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "agent right"]);

      yield* store.stepEnded("r1", "right", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "approve"]);

      yield* store.stepEnded("r1", "approve", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["running", null]);

      // One of them failed and paused the run: the others ending do not take that back.
      yield* store.stepStarted("r1", "again", "agent");
      yield* store.stepStarted("r1", "beside", "agent");
      yield* store.stepStarted("r1", "later", "wait");
      yield* store.runPaused("r1", "again gave up", true);
      yield* store.stepEnded("r1", "beside", "completed", null);
      yield* store.runResumed("r1");
      yield* store.runStatus("r1", "waiting", "later");
      const paused = yield* store.run("r1");
      assert.deepStrictEqual(
        [paused?.status, paused?.detail, Number(paused?.pauses), Number(paused?.held)],
        ["paused", "again gave up", 1, 1],
      );
      // The sweep's resume is for the pause it read, not for one that came after it.
      assert.isTrue(yield* store.runUnpaused("r1"));
      yield* store.runPaused("r1", "gave up again");
      assert.isFalse(
        yield* store.runUnpaused("r1", { pauses: 1, updatedAt: paused?.updated_at ?? "" }),
      );
      assert.equal((yield* store.run("r1"))?.status, "paused");
    }),
  ),
);

it.effect("keeps each thing a run touched once, with what the latest touch knew", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const issue = { kind: "issue", key: "i1", address: { scope: "me/app", key: "1" } };
      yield* store.referenceNoted("r1", null, {
        ...issue,
        title: "Crash",
        url: "https://x/1",
        state: "open",
      });
      yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
      // A kind the engine has never heard of comes back as it went in.
      const machine = { kind: "machine", key: "m1", address: { id: [1, 2] }, title: "box" };
      yield* store.referenceNoted("r1", "make", machine);
      yield* store.referenceNoted("r1", "fix", {
        ...issue,
        title: "Crash at noon",
        state: "closed",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          // Seen again by a step that already touched it, with nothing new: nobody is told.
          yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      assert.deepStrictEqual(yield* store.references("r1"), [
        {
          ...issue,
          title: "Crash at noon",
          url: "https://x/1",
          state: "closed",
          steps: ["triage", "fix"],
          origin: "trigger",
        },
        { ...machine, url: null, state: null, steps: ["make"], origin: "step" },
      ]);
      assert.deepStrictEqual(yield* store.references("r2"), []);
    }),
  ),
);

it.effect("counts what waits on a person, and finds the run's latest agent thread", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "fix",
          version: 1,
          engineTag: "fix@1",
          idempotencyKey: runId,
          input: {},
        });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 0, active: 0, total: 0 });
      yield* Effect.forEach(["r1", "r2", "r3"], start);
      yield* store.runPaused("r1", "the build failed");
      assert.isTrue(yield* store.runEnded("r3", "completed", null, null));
      // A second ending, such as a cancel that lost the race, is not recorded and says so.
      assert.isFalse(yield* store.runEnded("r3", "cancelled", "late", null));
      assert.equal((yield* store.run("r3"))?.status, "completed");
      // Every run still going, with no list limit: the guard on dropping a version reads this.
      assert.equal((yield* store.unfinished).length, 2);
      yield* store.waitOpened({
        runId: "r2",
        name: "merge",
        workflow: "fix",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Merge?"}',
        watchJson: null,
        deadline: null,
      });
      // A paused run and an open question each wait on someone; a plain wait does not.
      yield* store.waitOpened({
        runId: "r2",
        name: "ci",
        workflow: "fix",
        key: undefined,
        token: "u",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 2, active: 2, total: 3 });

      assert.deepStrictEqual(yield* store.latestThreads(["r1", "r2"]), new Map());
      yield* store.stepStarted("r2", "write", "agent");
      yield* store.stepThread("r2", "write", "thread-1", null, "turn-1");
      yield* store.stepStarted("r2", "review", "agent");
      yield* store.stepThread("r2", "review", "thread-2", "env-b", "turn-2");
      yield* store.stepStarted("r3", "write", "agent");
      yield* store.stepThread("r3", "write", "thread-3", null, "turn-3");
      yield* store.stepStarted("r3", "check", "step");
      assert.deepStrictEqual(
        yield* store.latestThreads(["r1", "r2", "r3", "r2", "missing"]),
        new Map([
          ["r2", { threadId: "thread-2", environmentId: "env-b" }],
          ["r3", { threadId: "thread-3", environmentId: null }],
        ]),
      );

      // A list's progress: steps done and failed, and the one started last, for every run asked.
      yield* store.stepEnded("r2", "write", "completed", null);
      yield* store.stepStarted("r1", "@pool:release", "queue");
      const progress = yield* store.progress(["r1", "r2"]);
      assert.deepStrictEqual(
        { ...progress.get("r2"), step: { ...progress.get("r2")?.step, startedAt: "" } },
        {
          done: 1,
          failed: 0,
          step: { name: "review", kind: "agent", status: "running", startedAt: "" },
        },
      );
      assert.isFalse(progress.has("r1"));

      // A parallel step that started later and already finished is not the current one.
      yield* store.stepStarted("r2", "tags/verify", "step");
      yield* store.stepEnded("r2", "tags/verify", "completed", null);
      const parallel = (yield* store.progress(["r2"])).get("r2");
      assert.strictEqual(parallel?.step?.name, "review");
      assert.strictEqual(parallel?.done, 2);
    }),
  ),
);

it.effect("one buffered signal goes to one wait, and a claimed wait keeps what woke it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const open = (runId: string) =>
        Effect.andThen(
          store.runStarted({
            runId,
            workflow: "gate",
            version: 1,
            engineTag: "gate@1",
            idempotencyKey: runId,
            input: {},
          }),
          store.waitOpened({
            runId,
            name: "go",
            workflow: "gate",
            key: "ready",
            token: `token-${runId}`,
            schemaJson: "{}",
            requestJson: null,
            watchJson: null,
            deadline: null,
          }),
        );
      yield* open("r1");
      yield* open("r2");
      // The parts of an address are kept apart: this one is for another workflow's other key.
      yield* store.mailPut({
        signalId: "other",
        address: { workflow: "gate:ready", channel: "x" },
        valueJson: "1",
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready:x" }]));

      yield* store.mailPut({
        signalId: "s1",
        address: { workflow: "gate", channel: "ready" },
        valueJson: '"yes"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      // Who sent it is kept beside the value, as the server said it on receiving it.
      assert.deepStrictEqual(
        (yield* store.mailNext([{ workflow: "gate", channel: "ready" }]))?.sender,
        sender,
      );
      // A wait on a channel takes the oldest signal, sent to the channel or straight to the wait.
      yield* store.mailPut({
        signalId: "later",
        address: { runId: "r1", wait: "go" },
        valueJson: '"no"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      const oldest = yield* store.mailNext([
        { runId: "r1", wait: "go" },
        { workflow: "gate", channel: "ready" },
      ]);
      assert.deepStrictEqual(
        [oldest?.signalId, oldest?.address],
        ["s1", { workflow: "gate", channel: "ready" }],
      );
      const woke = { expired: false, value: "yes" };
      assert.equal(yield* store.mailDeliver("s1", "r1", "go", woke), "delivered");
      // The second wait finds the signal gone and stays open for the next one.
      assert.equal(yield* store.mailDeliver("s1", "r2", "go", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      assert.isTrue(yield* store.signalSeen("s1"));
      // Nor can the id, sent again straight to that wait, claim it: one id wakes one wait.
      assert.isFalse(yield* store.waitSignalled("r2", "go", woke, "s1"));
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // And a kept copy of an id that already woke a wait straight wakes none: the two sends of a
      // retry that overlapped, one buffered and one delivered.
      yield* store.mailPut({
        signalId: "s1",
        address: { workflow: "gate", channel: "ready" },
        valueJson: '"yes"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      assert.equal(yield* store.mailDeliver("s1", "r2", "go", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // It is dropped, so a wait looking through its mail is not handed it again.
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready" }]));
      // A wait that is already claimed takes no second wake.
      assert.equal(yield* store.mailDeliver("other", "r1", "go", woke), "claimed");

      // Its wake is redone once the claim has gone unanswered for a while.
      assert.deepStrictEqual(yield* store.waitsToWake, []);
      yield* TestClock.adjust("1 minute");
      const again = yield* store.waitsToWake;
      assert.deepStrictEqual(
        again.map((wait) => [wait.run_id, wait.woke_json]),
        [["r1", JSON.stringify(woke)]],
      );

      // An id is remembered as long as its signal could have been kept, so a sender's retry
      // within a long time to live is still the same signal.
      yield* open("r3");
      yield* store.mailPut({
        signalId: "long",
        address: { runId: "r3", wait: "go" },
        valueJson: '"yes"',
        expiresAt: "1970-01-31T00:00:00.000Z",
        sender,
      });
      assert.equal(yield* store.mailDeliver("long", "r3", "go", woke), "delivered");
      yield* TestClock.adjust("10 days");
      yield* store.mailExpire;
      assert.isTrue(yield* store.signalSeen("long"));
    }),
  ),
);

it.effect.each([999, 1000])("buffered mail with a 1s TTL claimed after %i ms", (elapsed) =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const address = { workflow: "gate", channel: "ready" };
      yield* store.runStarted({
        runId: "r1",
        workflow: address.workflow,
        version: 1,
        engineTag: `${address.workflow}@1`,
        idempotencyKey: "r1",
        input: {},
      });
      yield* store.waitOpened({
        runId: "r1",
        name: "go",
        workflow: address.workflow,
        key: address.channel,
        token: "token",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      yield* store.mailPut({
        signalId: "first",
        address,
        valueJson: "1",
        expiresAt: "1970-01-01T00:00:01.000Z",
        sender,
      });
      yield* store.mailPut({
        signalId: "second",
        address,
        valueJson: "2",
        expiresAt: "1970-01-01T00:00:02.000Z",
        sender,
      });
      const selected = yield* store.mailNext([address]);
      assert.equal(selected?.signalId, "first");
      yield* TestClock.adjust(elapsed);
      const live = elapsed < 1000;
      assert.deepStrictEqual(
        {
          next: (yield* store.mailNext([address]))?.signalId,
          claim: yield* store.mailDeliver(selected!.signalId, "r1", "go", {
            expired: false,
            value: 1,
          }),
          waitOpen: (yield* store.waitAt({ runId: "r1", wait: "go" })) !== undefined,
          receipt: yield* store.signalSeen("first"),
          rowPresent: (yield* store.mailSender("first")) !== undefined,
        },
        live
          ? { next: "first", claim: "delivered", waitOpen: false, receipt: true, rowPresent: false }
          : { next: "second", claim: "gone", waitOpen: true, receipt: false, rowPresent: true },
      );
    }),
  ),
);

it.effect("tells the milestone hub of each run and question transition once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const hub = yield* MilestoneHub.MilestoneHub;
      const start = {
        runId: "r1",
        workflow: "review",
        version: 1,
        engineTag: "review@1",
        idempotencyKey: "k",
        input: {},
      };
      const ask = (name: string, request: Schema.Json) =>
        store.waitOpened({
          runId: "r1",
          name,
          workflow: "review",
          key: undefined,
          token: `token-${name}`,
          schemaJson: "{}",
          requestJson: WorkflowStore.jsonText(request),
          watchJson: null,
          deadline: null,
        });
      yield* store.runStarted(start);
      yield* store.runStarted(start);
      yield* ask("approve", { title: "Ship it?" });
      yield* ask("approve", { title: "Ship it?" });
      // A wait nobody is asked is no question.
      yield* store.waitOpened({
        runId: "r1",
        name: "checks",
        workflow: "review",
        key: undefined,
        token: "token-checks",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      yield* store.waitSignalled("r1", "approve", { expired: false, value: true });
      yield* store.waitSignalled("r1", "approve", { expired: false, value: false });
      yield* store.waitSignalled("r1", "checks", { expired: false, value: null });
      yield* ask("active", { title: "Continue?" });
      yield* store.waitSignalledIfActive("r1", "review", "active", { expired: false, value: true });
      yield* ask("later", {});
      yield* store.waitSignalled("r1", "later", { expired: true, value: null });
      yield* ask("last", { title: "Anything else?" });
      yield* store.runPaused("r1", "agent failed");
      yield* store.runPaused("r1", "agent failed again");
      yield* store.runUnpaused("r1");
      yield* store.runUnpaused("r1");
      // A run another run invoked is muted unless asked for, as a subagent's thread is.
      yield* store.runStarted({
        ...start,
        runId: "r2",
        idempotencyKey: "child",
        parent: { runId: "r1", wait: "child" },
      });
      // A fresh hub after restart has no memory of the earlier resolution events.
      const afterRestart = yield* Effect.gen(function* () {
        const restarted = yield* WorkflowStore.make;
        const freshHub = yield* MilestoneHub.MilestoneHub;
        yield* restarted.runEnded("r1", "cancelled", "stopped by a person", null);
        return (yield* freshHub.recent()).events;
      }).pipe(Effect.provide(Layer.fresh(MilestoneHub.layer)));
      yield* store.runEnded("r1", "completed", null, null);
      // An ended run opens no wait: it would claim channel mail meant for a live run.
      yield* ask("too late", { title: "Still there?" });
      assert.isUndefined(yield* store.waitAt({ runId: "r1", wait: "too late" }));

      assert.notInclude(
        (yield* hub.recent()).events.map((event) => event.workflowRunId),
        "r2",
      );
      const { events } = yield* hub.recent({ filter: { includeSubagentChildren: true } });
      assert.deepStrictEqual(
        [...events, ...afterRestart].map((event): unknown => {
          const { id: _id, occurredAt: _at, ...rest } = event;
          return rest;
        }),
        [
          { type: "workflow.run_started" },
          { type: "workflow.needs_input", step: "approve", question: "Ship it?" },
          { type: "workflow.input_resolved", step: "approve", resolution: "answered" },
          { type: "workflow.needs_input", step: "active", question: "Continue?" },
          { type: "workflow.input_resolved", step: "active", resolution: "answered" },
          { type: "workflow.needs_input", step: "later", question: "later" },
          { type: "workflow.input_resolved", step: "later", resolution: "expired" },
          { type: "workflow.needs_input", step: "last", question: "Anything else?" },
          { type: "workflow.run_paused", reason: "agent failed" },
          { type: "workflow.run_resumed" },
          {
            type: "workflow.run_started",
            isSubagentChild: true,
            workflowRunId: "r2",
            runTitle: "review child",
            parentWorkflowRunId: "r1",
          },
          { type: "workflow.input_resolved", step: "last", resolution: "cancelled" },
          { type: "workflow.run_ended", outcome: "cancelled", detail: "stopped by a person" },
        ].map((news) => ({
          projectId: null,
          threadId: null,
          parentThreadId: null,
          actor: { type: "system" },
          isSubagentChild: false,
          workflowRunId: "r1",
          workflow: "review",
          runTitle: "review k",
          parentWorkflowRunId: null,
          ...news,
        })),
      );
    }),
  ),
);

const started = (
  store: WorkflowStore.WorkflowStore["Service"],
  runId: string,
  workflow = "intake",
  parent?: WorkflowStore.RunParent,
) =>
  Effect.andThen(
    TestClock.adjust("1 second"),
    store.runStarted({
      runId,
      workflow,
      version: 1,
      engineTag: `${workflow}@1`,
      idempotencyKey: runId,
      input: { body: "a webhook payload" },
      parent,
    }),
  );

it.effect("keeps each workflow's latest skipped runs and deletes older ones with their steps", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const skipped = Effect.fnUntraced(function* (runId: string, workflow = "intake") {
        yield* started(store, runId, workflow);
        yield* store.stepStarted(runId, "look", "step");
        yield* store.stepEnded(runId, "look", "completed", null);
        yield* store.runEnded(runId, "skipped", "only a ping", null);
        yield* store.enginePruned(runId);
      });
      for (const n of [1, 2, 3, 4]) yield* skipped(`old${n}`);
      // Not deleted: it did something, its journal is still kept, or it invoked a run.
      yield* started(store, "done");
      yield* store.runEnded("done", "completed", null, null);
      yield* store.enginePruned("done");
      yield* started(store, "journaled");
      yield* store.runEnded("journaled", "skipped", "only a ping", null);
      yield* skipped("parent");
      yield* started(store, "invoked", "intake", { runId: "parent", wait: "w" });
      for (const n of [1, 2]) yield* skipped(`new${n}`);
      yield* skipped("other", "sweep");

      // A small batch leaves the rest to the next sweep.
      assert.equal(yield* store.pruneSkipped(2, 3), 3);
      assert.equal(yield* store.pruneSkipped(2, 100), 1);
      assert.equal(yield* store.pruneSkipped(2, 100), 0);

      const left = (yield* store.runs(undefined)).map((run) => run.run_id).toSorted();
      assert.deepStrictEqual(left, [
        "done",
        "invoked",
        "journaled",
        "new1",
        "new2",
        "other",
        "parent",
      ]);
      assert.deepStrictEqual(yield* store.steps("old1"), []);
      assert.equal((yield* store.steps("new1")).length, 1);

      // Keeping none deletes every skipped run the rules allow, in every workflow.
      assert.equal(yield* store.pruneSkipped(0, 100), 3);
      assert.deepStrictEqual((yield* store.runs(undefined)).map((run) => run.run_id).toSorted(), [
        "done",
        "invoked",
        "journaled",
        "parent",
      ]);
    }),
  ),
);

it.effect("reads that run on every change or sweep do not read every run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const [index, status] of ["skipped", "skipped", "completed", "running"].entries()) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        if (status !== "running") yield* store.runEnded(`r${index}`, status as never, null, null);
      }
      yield* store.runTags("r2", ["pr"]);
      const reads = {
        list: store.runs(undefined),
        listOfStatus: store.runs("skipped"),
        listOfWorkflow: store.runsWhere({ workflow: "intake" }),
        listOfWorkflowStatus: store.runsWhere({ workflow: "intake", status: "completed" }),
        listOfKeys: store.runsWhere({ workflow: "intake", keyPrefix: "hook:" }),
        listOfStatusTag: store.runsWhere({ status: "completed", tag: "pr" }),
        listPage: store.runsWhere({ workflow: "intake", before: "r2", limit: 1 }),
        counts: store.counts,
        unfinished: store.unfinished,
        untold: store.untold,
        waitsToWake: store.waitsToWake,
        pruneSkipped: store.pruneSkipped(1, 100),
      };
      const plans: Record<string, ReadonlyArray<string>> = {};
      for (const [name, read] of Object.entries(reads)) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* (read as Effect.Effect<unknown>).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        plans[name] = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((plan) => plan.map((row) => row.detail));
      }
      for (const [name, plan] of Object.entries(plans)) {
        // A scan of an index is fine: a partial one holds only the few rows it is for.
        const scans = plan.filter((detail) => /^SCAN (workflow_runs|c|r)$/.test(detail));
        assert.deepStrictEqual(scans, [], `${name}: ${JSON.stringify(plan)}`);
      }
      // A list of one status comes in index order, with no sort of every run of that status.
      assert.isFalse(
        plans.listOfStatus!.some((detail) => detail.includes("TEMP B-TREE")),
        JSON.stringify(plans.listOfStatus),
      );
      // The sweep stays on one workflow's skipped runs, not every workflow's.
      assert.isTrue(
        plans
          .pruneSkipped!.filter((detail) => /^(SCAN|SEARCH) (workflow_runs|r) /.test(detail))
          .every((detail) => detail.includes("workflow_runs_skipped")),
        JSON.stringify(plans.pruneSkipped),
      );
      // Tags are read from the index, not from each run of the status behind its large input.
      assert.isTrue(
        plans.listOfStatusTag!.some((detail) => detail.includes("workflow_runs_status_tags")),
        JSON.stringify(plans.listOfStatusTag),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ status: "completed", tag: "pr" })).map((run) => run.run_id),
        ["r2"],
      );
      // The list leaves skipped runs to their own index-ordered half.
      assert.isTrue(
        plans.list!.some((detail) => detail.includes("workflow_runs_listed")),
        JSON.stringify(plans.list),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ workflow: "intake", status: "skipped" })).map(
          (run) => run.run_id,
        ),
        ["r1", "r0"],
      );
    }),
  ),
);

it.effect("the expiry sweep reads only expired mail and receipts, not every one kept", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.mailExpire.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.deepStrictEqual(
        plan.filter((detail) => /^SCAN (workflow_mail|workflow_signals)$/.test(detail)),
        [],
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect(
  "the untold sweep finds each open wait's child by parent and wait, not every sibling",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.untold.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isTrue(
          plan.some((detail) => /^SEARCH c .*\(parent_run_id=\? AND parent_wait=\?\)/.test(detail)),
          JSON.stringify(plan),
        );
      }),
    ),
);

it.effect("the cancel recovery sweep starts from running steps, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.cancelsCutShort("onEnd").pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|r)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("the orphan sweep starts from unfinished runs, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.orphans.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|p)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("a page of one workflow's runs comes in index order, with no sort of all its runs", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const index of [0, 1, 2]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        yield* store.runEnded(`r${index}`, "completed", null, null);
      }
      for (const filter of [
        { workflow: "intake", limit: 25, omitResult: true },
        { workflow: "intake", before: "r2", limit: 25, omitResult: true },
      ]) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.runsWhere(filter).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isFalse(
          plan.some((detail) => detail.includes("TEMP B-TREE")),
          `${JSON.stringify(filter)}: ${JSON.stringify(plan)}`,
        );
      }
    }),
  ),
);

it.effect("pages of runs, each after the last run of the one before, list every run once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const index of [0, 1, 2, 3, 4]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
      }
      yield* store.runEnded("r2", "completed", null, "answer");
      const rows = yield* store.runsWhere({ workflow: "intake" });
      assert.equal(rows.find((row) => row.run_id === "r2")?.result_json, '"answer"');
      const all = rows.map((run) => run.run_id);
      assert.deepStrictEqual(all.toSorted(), ["r0", "r1", "r2", "r3", "r4"]);
      const paged: Array<string> = [];
      let before: string | undefined;
      while (true) {
        const page = yield* store.runsWhere({
          workflow: "intake",
          before,
          limit: 2,
          omitResult: true,
        });
        assert.isTrue(page.every((run) => run.result_json === null));
        paged.push(...page.map((run) => run.run_id));
        if (page.length < 2) break;
        before = page.at(-1)!.run_id;
      }
      // Runs started in the same instant are still told apart, so none is skipped or repeated.
      assert.deepStrictEqual(paged, all);
    }),
  ),
);

it.effect("a run waiting on you is listed however many runs started after it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "ask",
          version: 1,
          engineTag: "ask@1",
          idempotencyKey: runId,
          input: {},
        });
      yield* start("old");
      yield* store.runStatus("old", "waiting", "waiting on you");
      yield* store.waitOpened({
        runId: "old",
        name: "approve",
        workflow: "ask",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Ship it?"}',
        watchJson: null,
        deadline: null,
      });
      yield* start("paused");
      yield* store.runPaused("paused", "gave up", true);
      for (let index = 0; index < 500; index++) {
        yield* TestClock.adjust("1 second");
        yield* start(`new-${index}`);
        yield* store.runEnded(`new-${index}`, "completed", null, null);
      }
      assert.deepStrictEqual(
        (yield* store.requests).map((wait) => wait.run_id),
        ["old"],
      );
      // Needs you lists the paused runs and open questions it is sent; one it is not sent is lost.
      const listed = new Set((yield* store.runs(undefined)).map((run) => run.run_id));
      assert.isTrue(listed.has("old"));
      assert.isTrue(listed.has("paused"));
    }),
  ),
);

/** Runs in one pool `p` unless a place names another, and what the store did to their places. */
const pools = Effect.fnUntraced(function* (runIds: ReadonlyArray<string>) {
  const store = yield* WorkflowStore.WorkflowStore;
  const sql = yield* SqlClient.SqlClient;
  for (const runId of runIds) {
    yield* store.runStarted({
      runId,
      workflow: "pooled",
      version: 1,
      engineTag: "pooled@1",
      idempotencyKey: runId,
      input: {},
    });
  }
  const named = (given: ReadonlyArray<WorkflowStore.PlaceRow>) =>
    given.map((place) => `${place.run_id}/${place.name}`);
  return {
    /** Asks for a place, and says whether the run holds it now. */
    ask: (runId: string, name: string, size: number, pool = "p") =>
      Effect.map(store.placeAsked({ runId, name, pool, size }), (asked) => asked.held),
    pause: (runId: string) => store.runPaused(runId, "a step failed"),
    /** Resumes the run, and returns the places that gave out. */
    resume: (runId: string) =>
      Effect.andThen(
        Effect.andThen(store.runUnpaused(runId), store.placesBack(runId)),
        Effect.map(store.placesGiven, named),
      ),
    /** Gives a place back, and returns the places that gave out. */
    leave: (runId: string, name: string) =>
      Effect.andThen(store.placeLeft(runId, name), Effect.map(store.placesGiven, named)),
    held: Effect.map(
      sql<{ readonly place: string }>`
        SELECT run_id || '/' || name AS place FROM workflow_pool_places
        WHERE state IN ('held', 'back') ORDER BY seq
      `,
      (rows) => rows.map((row) => row.place),
    ),
  };
});

it.effect("a resumed run takes back every place it had or none, ahead of whoever is queued", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave, held } = yield* pools(["a", "e", "h", "z"]);
      // Three runs that each held two of the pool's three places, one after the other.
      for (const runId of ["a", "e", "h"]) {
        assert.deepStrictEqual(
          [yield* ask(runId, "one", 3), yield* ask(runId, "two", 3)],
          [true, true],
        );
        yield* pause(runId);
      }
      assert.deepStrictEqual(yield* resume("a"), ["a/one", "a/two"]);
      // One place is free. Taking it would leave `e` holding a place while it cannot go on.
      assert.deepStrictEqual(yield* resume("e"), []);
      assert.deepStrictEqual(yield* resume("h"), []);
      assert.deepStrictEqual(yield* held, ["a/one", "a/two"]);
      // A newcomer does not take the free place from the runs that wait to come back.
      assert.isFalse(yield* ask("z", "one", 3));
      assert.deepStrictEqual(yield* leave("a", "one"), ["e/one", "e/two"]);
      assert.deepStrictEqual(yield* leave("a", "two"), []);
      // `h` comes back as soon as two are free, and the newcomer takes the place after that.
      assert.deepStrictEqual(yield* leave("e", "one"), ["h/one", "h/two"]);
      assert.deepStrictEqual(yield* leave("e", "two"), ["z/one"]);
      assert.deepStrictEqual(yield* held, ["h/one", "h/two", "z/one"]);
    }),
  ),
);

it.effect("a resumed run holds nothing in one pool while it waits for a place in another", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave, held } = yield* pools(["a", "y"]);
      assert.deepStrictEqual(
        [yield* ask("a", "outer", 1, "p"), yield* ask("a", "inner", 1, "q")],
        [true, true],
      );
      yield* pause("a");
      assert.isTrue(yield* ask("y", "outer", 1, "p"));
      // `q` is free, but `a` cannot go on without `p`, and `y` needs `q` to ever leave `p`.
      assert.deepStrictEqual(yield* resume("a"), []);
      assert.deepStrictEqual(yield* held, ["y/outer"]);
      assert.isTrue(yield* ask("y", "inner", 1, "q"));
      assert.deepStrictEqual(yield* leave("y", "inner"), []);
      assert.deepStrictEqual(yield* leave("y", "outer"), ["a/outer", "a/inner"]);
    }),
  ),
);

it.effect("a pool lets in no more than the smallest limit of those inside it", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, leave, held } = yield* pools(["two", "three", "four", "n"]);
      assert.isTrue(yield* ask("two", "one", 2));
      assert.isTrue(yield* ask("three", "one", 3));
      // Three would fit by its own limit, but one of those inside asked for two.
      assert.isFalse(yield* ask("four", "one", 3));
      assert.isFalse(yield* ask("n", "lock", 1));
      // The one in line first goes in when there is room for it; the lock waits for an empty pool.
      assert.deepStrictEqual(yield* leave("two", "one"), ["four/one"]);
      assert.deepStrictEqual(yield* leave("three", "one"), []);
      assert.deepStrictEqual(yield* leave("four", "one"), ["n/lock"]);
      assert.deepStrictEqual(yield* held, ["n/lock"]);
    }),
  ),
);

it.effect("a run paused again before its places came back keeps nobody waiting", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave } = yield* pools(["a", "y", "z"]);
      assert.isTrue(yield* ask("a", "lock", 1));
      yield* pause("a");
      assert.isTrue(yield* ask("y", "lock", 1));
      assert.deepStrictEqual(yield* resume("a"), []);
      yield* pause("a");
      assert.deepStrictEqual(yield* leave("y", "lock"), []);
      assert.isTrue(yield* ask("z", "lock", 1));
      assert.deepStrictEqual(yield* resume("a"), []);
      assert.deepStrictEqual(yield* leave("z", "lock"), ["a/lock"]);
    }),
  ),
);

it.effect(
  "storeSetCas and storeDeleteCas handle concurrent CAS races and fail closed on non-CAS rows",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const sql = yield* SqlClient.SqlClient;
        const key = "prd-discussion/roles/reviewer";

        // Concurrent create race: only one writer succeeds with expectedEtag = null.
        const createResults = yield* Effect.all(
          Array.from({ length: 6 }, (_, index) =>
            store.storeSetCas(key, { label: `Reviewer ${index}` }, null, `etag-create-${index}`),
          ),
          { concurrency: "unbounded" },
        );
        const createWinners = createResults.filter((result) => result.status === "updated");
        const createConflicts = createResults.filter((result) => result.status === "conflict");
        assert.equal(createWinners.length, 1);
        assert.equal(createConflicts.length, 5);
        const firstWinner = createWinners[0]!;
        for (const conflict of createConflicts) {
          assert.equal(conflict.currentEtag, firstWinner.etag);
          assert.deepStrictEqual(conflict.currentValue, firstWinner.value);
        }

        // Concurrent update race with the same expectedEtag: exactly one writer wins.
        const updateResults = yield* Effect.all(
          Array.from({ length: 6 }, (_, index) =>
            store.storeSetCas(
              key,
              { label: `Updated ${index}` },
              firstWinner.etag,
              `etag-update-${index}`,
            ),
          ),
          { concurrency: "unbounded" },
        );
        const updateWinners = updateResults.filter((result) => result.status === "updated");
        const updateConflicts = updateResults.filter((result) => result.status === "conflict");
        assert.equal(updateWinners.length, 1);
        assert.equal(updateConflicts.length, 5);
        const secondWinner = updateWinners[0]!;
        assert.notEqual(secondWinner.etag, firstWinner.etag);
        for (const conflict of updateConflicts) {
          assert.equal(conflict.currentEtag, secondWinner.etag);
          assert.deepStrictEqual(conflict.currentValue, secondWinner.value);
        }

        // Concurrent update vs delete with the same expectedEtag: exactly one wins.
        const [updateAttempt, deleteAttempt] = yield* Effect.all(
          [
            store.storeSetCas(key, { label: "Late update" }, secondWinner.etag, "etag-late"),
            store.storeDeleteCas(key, secondWinner.etag),
          ],
          { concurrency: "unbounded" },
        );
        const winners = [
          updateAttempt.status === "updated",
          deleteAttempt.status === "deleted",
        ].filter(Boolean);
        assert.equal(winners.length, 1);

        // Legacy / non-CAS row (e.g. written by workflow T3.store.entry) must fail closed on CAS ops.
        const reservedKey = "prd-discussion/release-state/run-legacy";
        yield* sql`
        INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES (${reservedKey}, ${WorkflowStore.jsonText({ state: "checking" })}, '2026-01-01T00:00:00.000Z')
      `;
        const clobberNull = yield* store.storeSetCas(
          reservedKey,
          { state: "tampered" },
          null,
          "etag-tamper",
        );
        assert.deepStrictEqual(clobberNull, {
          status: "conflict",
          key: reservedKey,
          currentEtag: null,
          currentValue: { state: "checking" },
        });
        const deleteLegacy = yield* store.storeDeleteCas(reservedKey, "etag-tamper");
        assert.deepStrictEqual(deleteLegacy, {
          status: "conflict",
          key: reservedKey,
          currentEtag: null,
          currentValue: { state: "checking" },
        });
      }),
    ),
);

it.effect(
  "storeSetCas and storeDeleteCas prevent delete-recreate ABA with non-reusable etags",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const key = "prd-discussion/presets/default";

        const created = yield* store.storeSetCas(key, { name: "v1" }, null, "uuid-1");
        assert.equal(created.status, "updated");
        if (created.status !== "updated") return;

        const deleted = yield* store.storeDeleteCas(key, created.etag);
        assert.deepStrictEqual(deleted, { status: "deleted", key });

        // Recreating the same key gets a brand-new etag; stale client holding `uuid-1` is rejected.
        const recreated = yield* store.storeSetCas(key, { name: "recreated" }, null, "uuid-2");
        assert.equal(recreated.status, "updated");
        if (recreated.status !== "updated") return;
        assert.notEqual(recreated.etag, created.etag);

        const abaSet = yield* store.storeSetCas(
          key,
          { name: "stale-aba-write" },
          created.etag,
          "uuid-3",
        );
        assert.deepStrictEqual(abaSet, {
          status: "conflict",
          key,
          currentEtag: recreated.etag,
          currentValue: { name: "recreated" },
        });

        const abaDelete = yield* store.storeDeleteCas(key, created.etag);
        assert.deepStrictEqual(abaDelete, {
          status: "conflict",
          key,
          currentEtag: recreated.etag,
          currentValue: { name: "recreated" },
        });
      }),
    ),
);

it.effect(
  "waitSignalledIfActive and mailPutIfActive enforce ownership, active state, and race atomically with runEnded",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const sql = yield* SqlClient.SqlClient;

        yield* store.runStarted({
          runId: "prd-1",
          workflow: "prd-discussion",
          version: 1,
          engineTag: "prd-discussion@1",
          idempotencyKey: "k1",
          input: {},
        });
        yield* store.runStarted({
          runId: "other-1",
          workflow: "release",
          version: 1,
          engineTag: "release@1",
          idempotencyKey: "k2",
          input: {},
        });

        // Unknown run and wrong workflow are rejected with zero writes.
        assert.deepStrictEqual(
          yield* store.mailPutIfActive({
            runId: "missing",
            workflow: "prd-discussion",
            signalId: "sig-missing",
            address: { workflow: "prd-discussion", channel: "prd-discussion:interject:missing" },
            valueJson: WorkflowStore.jsonText({ text: "hi" }),
            expiresAt: "2099-01-01T00:00:00.000Z",
            sender,
          }),
          { outcome: "not_found" },
        );
        assert.deepStrictEqual(
          yield* store.mailPutIfActive({
            runId: "other-1",
            workflow: "prd-discussion",
            signalId: "sig-wrong-wf",
            address: { workflow: "prd-discussion", channel: "prd-discussion:interject:other-1" },
            valueJson: WorkflowStore.jsonText({ text: "hi" }),
            expiresAt: "2099-01-01T00:00:00.000Z",
            sender,
          }),
          { outcome: "wrong_workflow", actualWorkflow: "release" },
        );

        // Active run wait claim succeeds once, then reports already_delivered on duplicate signalId.
        yield* store.waitOpened({
          runId: "prd-1",
          name: "drain/1",
          workflow: "prd-discussion",
          key: "prd-discussion:interject:prd-1",
          token: "tok-1",
          schemaJson: WorkflowStore.jsonText({ type: "object" }),
          requestJson: null,
          watchJson: null,
          deadline: null,
        });
        assert.deepStrictEqual(
          yield* store.waitSignalledIfActive(
            "prd-1",
            "prd-discussion",
            "drain/1",
            { expired: false, value: { text: "ping" } },
            "sig-1",
          ),
          { outcome: "claimed" },
        );
        assert.deepStrictEqual(
          yield* store.waitSignalledIfActive(
            "prd-1",
            "prd-discussion",
            "drain/1",
            { expired: false, value: { text: "ping" } },
            "sig-1",
          ),
          { outcome: "already_delivered" },
        );
        assert.deepStrictEqual(
          yield* store.mailPutIfActive({
            runId: "prd-1",
            workflow: "prd-discussion",
            signalId: "sig-1",
            address: { workflow: "prd-discussion", channel: "prd-discussion:interject:prd-1" },
            valueJson: WorkflowStore.jsonText({ text: "ping" }),
            expiresAt: "2099-01-01T00:00:00.000Z",
            sender,
          }),
          { outcome: "already_delivered" },
        );

        // Concurrent race between runEnded and mailPutIfActive across multiple runs.
        for (let i = 0; i < 10; i++) {
          const raceRunId = `race-${i}`;
          const signalId = `race-sig-${i}`;
          yield* store.runStarted({
            runId: raceRunId,
            workflow: "prd-discussion",
            version: 1,
            engineTag: "prd-discussion@1",
            idempotencyKey: raceRunId,
            input: {},
          });
          const [ended, put] = yield* Effect.all(
            [
              store.runEnded(raceRunId, "completed", null, { ok: true }),
              store.mailPutIfActive({
                runId: raceRunId,
                workflow: "prd-discussion",
                signalId,
                address: {
                  workflow: "prd-discussion",
                  channel: `prd-discussion:interject:${raceRunId}`,
                },
                valueJson: WorkflowStore.jsonText({ text: "race" }),
                expiresAt: "2099-01-01T00:00:00.000Z",
                sender,
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.isTrue(ended);
          const mailRows =
            yield* sql`SELECT signal_id FROM workflow_mail WHERE signal_id = ${signalId}`;
          if (put.outcome === "ended") {
            assert.equal(put.status, "completed");
            assert.equal(mailRows.length, 0);
          } else {
            assert.deepStrictEqual(put, { outcome: "buffered" });
            assert.equal(mailRows.length, 1);
          }
        }
      }),
    ),
);

it("cuts a long detail between grapheme clusters", () => {
  const flag = "\u{1F1FA}\u{1F1F8}";
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1998)}${flag}`), "a".repeat(1998));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}e\u0301`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}\u1000\u102b`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut("a".repeat(2001)), "a".repeat(2000));
});

it.live(
  "chief-steward@4 supports slice chains, readOnlyVerify without polluting writers, rollback re-verification, and preflight isolation",
  () =>
    Effect.gen(function* () {
      assert.isFalse(isSteward({ workflow: "chief-steward", version: 2 }));
      assert.isTrue(isSteward({ workflow: "chief-steward", version: 3 }));
      assert.isTrue(isSteward({ workflow: "chief-steward", version: 4 }));
      assert.isFalse(isSteward({ workflow: "prd-discussion", version: 4 }));

      assert.deepStrictEqual(classifyStewardStep("preflight/workspace"), {
        audit: false,
        triage: false,
        readOnlyVerify: false,
        writer: false,
        review: false,
        preflight: true,
        runtimeVerify: false,
        needsWorkspace: false,
        development: undefined,
      });
      assert.deepStrictEqual(classifyStewardStep("build/slice/s1/evidence-verify/1/retry/1"), {
        audit: false,
        triage: false,
        readOnlyVerify: true,
        writer: false,
        review: false,
        preflight: false,
        runtimeVerify: false,
        needsWorkspace: true,
        development: undefined,
      });
      assert.deepStrictEqual(classifyStewardStep("build/integration/spec-audit/1/retry/1"), {
        audit: true,
        triage: false,
        readOnlyVerify: false,
        writer: false,
        review: false,
        preflight: false,
        runtimeVerify: false,
        needsWorkspace: true,
        development: undefined,
      });
      for (const auditStep of [
        "build/spec-audit/1/superseded/1",
        "build/integration/spec-audit/1/superseded/1",
        "build/slice/S1/spec-audit/1/superseded/1",
      ]) {
        assert.deepStrictEqual(classifyStewardStep(auditStep), {
          audit: true,
          triage: false,
          readOnlyVerify: false,
          writer: false,
          review: false,
          preflight: false,
          runtimeVerify: false,
          needsWorkspace: true,
          development: undefined,
        });
      }
      assert.deepStrictEqual(classifyStewardStep("build/evidence-verify/1/superseded/1"), {
        audit: false,
        triage: false,
        readOnlyVerify: true,
        writer: false,
        review: false,
        preflight: false,
        runtimeVerify: false,
        needsWorkspace: true,
        development: undefined,
      });
      assert.deepStrictEqual(classifyStewardStep("build/implement/1/superseded/1"), {
        audit: false,
        triage: false,
        readOnlyVerify: false,
        writer: true,
        review: false,
        preflight: false,
        runtimeVerify: false,
        needsWorkspace: true,
        development: "build/implement/1",
      });
      assert.strictEqual(
        developmentStep("build/implement/1/retry/1/superseded/2"),
        "build/implement/1",
      );
      assert.strictEqual(
        developmentStep("build/slice/s1/implement/1/part/2/retry/1"),
        "build/slice/s1/implement/1/part/2",
      );
      assert.strictEqual(developmentStep("build/slice/s2/ce-tests/1"), "build/slice/s2/ce-tests/1");
      assert.strictEqual(
        developmentStep("build/slice/auth-flow/runtime-verify/1/0/part/1/retry/1"),
        "build/slice/auth-flow/runtime-verify/1/0/part/1",
      );
      assert.strictEqual(
        developmentStep("build/integration/runtime-verify/1/0"),
        "build/integration/runtime-verify/1/0",
      );
      assert.isUndefined(developmentStep("build/slice/s1/evidence-verify/1"));
      assert.isUndefined(developmentStep("build/integration/spec-audit/1"));
      assert.isUndefined(developmentStep("preflight/workspace"));

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "steward-v4-" }));
      const project = path.join(home, "repo");
      const wt = path.join(home, "wt-v4");
      const branch = "chief-steward/v4";
      yield* fs.makeDirectory(project);
      const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
        const result = yield* runner.run({
          cwd,
          command: "git",
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
        });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* git(project, "init", "-b", "main");
      yield* git(project, "commit", "--allow-empty", "-m", "base");
      const baseSha = yield* git(project, "rev-parse", "HEAD");
      yield* git(project, "worktree", "add", "-b", branch, wt, baseSha);

      const coderModel = { instanceId: "codex", model: "gpt-6.3-astra" };
      const auditModel = { instanceId: "claude", model: "claude-opus-5-5" };
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-16T00:00:00.000Z",
          models: [
            { slug: coderModel.model, name: coderModel.model, isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: ProviderInstanceId.make("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-16T00:00:00.000Z",
          models: [
            { slug: auditModel.model, name: auditModel.model, isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
      ];

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          const { steward } = store;
          const runId = "steward-v4-run";
          const workflow = "chief-steward";
          yield* store.runStarted({
            runId,
            workflow,
            version: 4,
            engineTag: "chief-steward@4",
            idempotencyKey: runId,
            input: { project, candidates: [coderModel, auditModel] },
          });

          const starts: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
          const agents: WorkflowAgents["Service"] = {
            stewardContext: () =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
              }),
            start: (input) =>
              Effect.sync(() => {
                starts.push(input);
                const strategy = input.launch?.workspace;
                const worktreePath =
                  strategy?.type === "existing_worktree"
                    ? strategy.worktreePath
                    : strategy?.type === "worktree"
                      ? wt
                      : undefined;
                return { threadId: input.key, turnId: input.key, worktreePath };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("stopped"),
          };

          const dispatch = (
            step: string,
            model = coderModel,
            workspace:
              | { type: "worktree"; baseRef: string; branch?: string }
              | { type: "existing_worktree"; worktreePath: string; branch?: string }
              | undefined = { type: "worktree", baseRef: baseSha, branch },
          ) =>
            startSteward(
              store,
              agents,
              {
                key: step,
                origin: { runId, workflow, step },
                project,
                title: step,
                prompt: step,
                outputSchema: undefined,
                model,
                environment: undefined,
                thread: undefined,
                launch: workspace ? { workspace } : undefined,
              },
              undefined,
              45 * 60_000,
            );

          const preflight = yield* dispatch("preflight/workspace", coderModel, undefined);
          assert.strictEqual(starts.at(-1)?.launch?.interactionMode, "plan");
          yield* finishSteward(store, agents, runId, preflight.turnId, preflight, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { ready: true },
          });
          const preflightRetry = yield* dispatch(
            "preflight/workspace/retry/1",
            coderModel,
            undefined,
          );
          yield* finishSteward(store, agents, runId, preflightRetry.turnId, preflightRetry, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { ready: true },
          });
          const afterPreflight = yield* steward.read(runId);
          assert.strictEqual(afterPreflight.spent, 0);
          assert.deepStrictEqual(afterPreflight.retries, {});
          assert.deepStrictEqual(afterPreflight.writers, []);
          assert.isUndefined(afterPreflight.development);
          assert.isUndefined(afterPreflight.workspace);

          assert.strictEqual(
            (yield* Effect.flip(dispatch("build/slice/s1/evidence-verify/1", auditModel))).message,
            "Refusing an unverified workspace",
          );

          const s1Impl = yield* dispatch("build/slice/s1/implement/1", coderModel);
          yield* fs.writeFileString(path.join(wt, "slice1.txt"), "s1").pipe(Effect.orDie);
          yield* git(wt, "add", "slice1.txt");
          yield* git(wt, "commit", "-m", "slice 1");
          const sha1 = yield* git(wt, "rev-parse", "HEAD");
          yield* finishSteward(store, agents, runId, s1Impl.turnId, s1Impl, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { commitSha: sha1, workingTreeClean: true, branch, worktreePath: wt },
          });

          const s1Verify = yield* dispatch("build/slice/s1/runtime-verify/1/0", coderModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(store, agents, runId, s1Verify.turnId, s1Verify, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              commitSha: sha1,
              workingTreeClean: true,
              branch,
              worktreePath: wt,
              passed: true,
              scenarioChecks: [{ label: "slice-1", passed: true }],
            },
          });
          assert.strictEqual((yield* steward.read(runId)).tested, sha1);

          const evidenceTurn = yield* dispatch("build/slice/s1/evidence-verify/1", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          assert.strictEqual(starts.at(-1)?.launch?.interactionMode, "plan");
          assert.strictEqual(starts.at(-1)?.launch?.workspace?.type, "existing_worktree");
          assert.strictEqual(
            (yield* Effect.flip(
              dispatch("build/slice/s1/spec-audit/1", auditModel, {
                type: "existing_worktree",
                worktreePath: wt,
                branch,
              }),
            )).message,
            "Workspace already in use",
          );
          const duringEvidence = yield* steward.read(runId);
          assert.deepStrictEqual(duringEvidence.writers, [coderModel.model]);
          assert.strictEqual(duringEvidence.tested, sha1);
          assert.isTrue(
            duringEvidence.dispatches["build/slice/s1/evidence-verify/1"]?.readOnlyVerify,
          );
          yield* finishSteward(store, agents, runId, evidenceTurn.turnId, evidenceTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { passed: true, commitSha: sha1, workingTreeClean: true },
          });
          const afterEvidence = yield* steward.read(runId);
          assert.deepStrictEqual(afterEvidence.writers, [coderModel.model]);
          assert.strictEqual(afterEvidence.tested, sha1);
          assert.strictEqual(afterEvidence.workspace?.cleanSha, sha1);

          const paused = yield* steward.receive(
            {
              runId,
              messageId: "pause-verify",
              control: { action: "pause", epoch: afterEvidence.epoch },
              value: null,
            },
            "device",
          );
          const verifyMode = yield* steward.receive(
            {
              runId,
              messageId: "return-verify",
              control: { action: "return_verify", epoch: paused.state.epoch },
              value: null,
            },
            "device",
          );
          assert.strictEqual(verifyMode.state.mode, "verify");
          assert.strictEqual(
            (yield* Effect.flip(dispatch("build/slice/s1/implement/2", coderModel))).message,
            "Manual handback permits verification only",
          );
          const evidenceInVerifyMode = yield* dispatch(
            "build/slice/s1/evidence-verify/2",
            auditModel,
            { type: "existing_worktree", worktreePath: wt, branch },
          );
          assert.strictEqual(starts.at(-1)?.launch?.interactionMode, "plan");
          yield* finishSteward(
            store,
            agents,
            runId,
            evidenceInVerifyMode.turnId,
            evidenceInVerifyMode,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: { passed: true, commitSha: sha1 },
            },
          );
          assert.strictEqual((yield* steward.read(runId)).tested, sha1);

          const pauseAgain = yield* steward.receive(
            {
              runId,
              messageId: "pause-continue",
              control: { action: "pause", epoch: (yield* steward.read(runId)).epoch },
              value: null,
            },
            "device",
          );
          yield* steward.receive(
            {
              runId,
              messageId: "return-continue",
              control: { action: "return_continue", epoch: pauseAgain.state.epoch },
              value: null,
            },
            "device",
          );

          const s2Impl = yield* dispatch("build/slice/s2/implement/1", coderModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* fs.writeFileString(path.join(wt, "slice2.txt"), "bad").pipe(Effect.orDie);
          yield* git(wt, "add", "slice2.txt");
          yield* git(wt, "commit", "-m", "bad regression");
          const sha2 = yield* git(wt, "rev-parse", "HEAD");
          yield* finishSteward(store, agents, runId, s2Impl.turnId, s2Impl, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { commitSha: sha2, workingTreeClean: true, branch, worktreePath: wt },
          });
          const afterS2 = yield* steward.read(runId);
          assert.isDefined(afterS2.development?.["build/slice/s1/implement/1"]);
          assert.isDefined(afterS2.development?.["build/slice/s2/implement/1"]);
          assert.strictEqual(afterS2.workspace?.cleanSha, sha2);
          assert.isUndefined(afterS2.tested);

          yield* git(wt, "reset", "--hard", sha1);
          yield* fs.writeFileString(path.join(wt, "dirty.tmp"), "dirty").pipe(Effect.orDie);
          const dirtyEvidence = yield* dispatch("build/integration/evidence-verify/1", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(store, agents, runId, dirtyEvidence.turnId, dirtyEvidence, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { passed: true, commitSha: sha1 },
          });
          assert.isUndefined((yield* steward.read(runId)).tested);
          assert.strictEqual((yield* steward.read(runId)).workspace?.cleanSha, sha2);

          yield* fs.remove(path.join(wt, "dirty.tmp")).pipe(Effect.orDie);
          const failedEvidence = yield* dispatch(
            "build/integration/evidence-verify/2",
            auditModel,
            {
              type: "existing_worktree",
              worktreePath: wt,
              branch,
            },
          );
          yield* finishSteward(store, agents, runId, failedEvidence.turnId, failedEvidence, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { passed: false, commitSha: sha1 },
          });
          assert.isUndefined((yield* steward.read(runId)).tested);

          const cleanEvidence = yield* dispatch("build/integration/evidence-verify/3", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(store, agents, runId, cleanEvidence.turnId, cleanEvidence, {
            ending: "completed",
            detail: "",
            reply: "",
            output: { passed: true, commitSha: sha1 },
          });
          const afterRollbackVerify = yield* steward.read(runId);
          assert.strictEqual(afterRollbackVerify.workspace?.cleanSha, sha1);
          assert.strictEqual(afterRollbackVerify.tested, sha1);
          assert.deepStrictEqual(afterRollbackVerify.writers, [coderModel.model]);

          const nonSafetyAudit = yield* dispatch("build/integration/spec-audit/1", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(store, agents, runId, nonSafetyAudit.turnId, nonSafetyAudit, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "blocked",
              findings: [
                { id: "F-1", category: "contract_violation", severity: "blocker", status: "open" },
              ],
            },
          });
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: false,
          });
          assert.include(
            (yield* Effect.flip(
              sealSteward(store, runId, {
                op: "seal",
                sha: sha1,
                runtimeSha: sha1,
                auditSha: sha1,
                worktreePath: wt,
              }),
            )).message,
            "Missing matching test, audit or Git evidence",
          );

          const safetyBlockedAudit = yield* dispatch("build/integration/spec-audit/2", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(
            store,
            agents,
            runId,
            safetyBlockedAudit.turnId,
            safetyBlockedAudit,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  { id: "F-SEC", category: "safety_data", severity: "blocker", status: "open" },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(
              sealSteward(store, runId, {
                op: "seal",
                sha: sha1,
                runtimeSha: sha1,
                auditSha: sha1,
                worktreePath: wt,
                hostResolvedNonSafety: true,
              }),
            )).message,
            "Missing matching test, audit or Git evidence",
          );

          const approvedAudit = yield* dispatch("build/integration/spec-audit/3", auditModel, {
            type: "existing_worktree",
            worktreePath: wt,
            branch,
          });
          yield* finishSteward(store, agents, runId, approvedAudit.turnId, approvedAudit, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "approved",
              findings: [
                {
                  id: "F-SEC",
                  category: "safety_data",
                  severity: "blocker",
                  status: "closed",
                  summary: "Safety check fixed",
                  evidence: "Verified by security test",
                },
                {
                  id: "F-1",
                  severity: "blocker",
                  status: "closed",
                  summary: "Contract mismatch fixed",
                  evidence: "Verified in integration test",
                },
              ],
            },
          });
          assert.strictEqual((yield* steward.read(runId)).audited, sha1);

          assert.isTrue(
            yield* sealSteward(store, runId, {
              op: "seal",
              sha: sha1,
              runtimeSha: sha1,
              auditSha: sha1,
              worktreePath: wt,
            }),
          );
          const final = yield* steward.read(runId);
          assert.strictEqual(final.phase, "delivered");
          assert.strictEqual(final.sealed, sha1);
        }),
      );
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.live(
  "chief-steward@4 rejects model waived/deferred findings, clears stale audit state on re-audit, and gates hostResolvedNonSafety sealing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-v4-audit-" }),
      );
      const project = path.join(home, "repo");
      const wt = path.join(home, "wt-v4-audit");
      const branch = "chief-steward/v4-audit";
      yield* fs.makeDirectory(project);
      const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
        const result = yield* runner.run({
          cwd,
          command: "git",
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
        });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* git(project, "init", "-b", "main");
      yield* git(project, "commit", "--allow-empty", "-m", "base");
      const baseSha = yield* git(project, "rev-parse", "HEAD");
      yield* git(project, "worktree", "add", "-b", branch, wt, baseSha);

      const coderModel = { instanceId: "codex", model: "gpt-6.3-astra" };
      const auditModel = { instanceId: "claude", model: "claude-opus-5-5" };
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-16T00:00:00.000Z",
          models: [
            { slug: coderModel.model, name: coderModel.model, isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: ProviderInstanceId.make("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-16T00:00:00.000Z",
          models: [
            { slug: auditModel.model, name: auditModel.model, isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
      ];

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          const { steward } = store;
          const runId = "steward-v4-audit-security";
          const workflow = "chief-steward";
          yield* store.runStarted({
            runId,
            workflow,
            version: 4,
            engineTag: "chief-steward@4",
            idempotencyKey: runId,
            input: { project, candidates: [coderModel, auditModel] },
          });

          const agents: WorkflowAgents["Service"] = {
            stewardContext: () =>
              Effect.succeed({
                projectRoot: project,
                fallback: coderModel,
                providers,
              }),
            start: (input) =>
              Effect.sync(() => {
                const strategy = input.launch?.workspace;
                const worktreePath =
                  strategy?.type === "existing_worktree"
                    ? strategy.worktreePath
                    : strategy?.type === "worktree"
                      ? wt
                      : undefined;
                return { threadId: input.key, turnId: input.key, worktreePath };
              }),
            result: () => Effect.never,
            interrupt: () => Effect.succeed("stopped"),
          };

          const dispatch = (
            step: string,
            model = coderModel,
            workspace:
              | { type: "worktree"; baseRef: string; branch?: string }
              | { type: "existing_worktree"; worktreePath: string; branch?: string } = {
              type: "existing_worktree",
              worktreePath: wt,
              branch,
            },
          ) =>
            startSteward(
              store,
              agents,
              {
                key: step,
                origin: { runId, workflow, step },
                project,
                title: step,
                prompt: step,
                outputSchema: undefined,
                model,
                environment: undefined,
                thread: undefined,
                launch: { workspace },
              },
              undefined,
              45 * 60_000,
            );

          const implTurn = yield* dispatch("build/slice/s1/implement/1", coderModel, {
            type: "worktree",
            baseRef: baseSha,
            branch,
          });
          yield* fs.writeFileString(path.join(wt, "feature.txt"), "v1\n").pipe(Effect.orDie);
          yield* git(wt, "add", "feature.txt");
          yield* git(wt, "commit", "-m", "feature v1");
          const sha1 = yield* git(wt, "rev-parse", "HEAD");
          yield* finishSteward(store, agents, runId, implTurn.turnId, implTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              commitSha: sha1,
              workingTreeClean: true,
              branch,
              worktreePath: wt,
              passed: true,
              scenarioChecks: [{ label: "unit", passed: true }],
            },
          });
          assert.strictEqual((yield* steward.read(runId)).tested, sha1);

          const sealAttempt = (hostResolvedNonSafety?: boolean) =>
            sealSteward(store, runId, {
              op: "seal",
              sha: sha1,
              runtimeSha: sha1,
              auditSha: sha1,
              worktreePath: wt,
              ...(hostResolvedNonSafety ? { hostResolvedNonSafety } : {}),
            });

          const waivedSafetyCases: ReadonlyArray<{
            readonly step: string;
            readonly verdict: "approved" | "blocked";
            readonly findings: ReadonlyArray<Schema.Json>;
          }> = [
            {
              step: "build/integration/spec-audit/1",
              verdict: "approved",
              findings: [
                { id: "F-SEC-W1", category: "safety_data", severity: "blocker", status: "waived" },
              ],
            },
            {
              step: "build/integration/spec-audit/2",
              verdict: "approved",
              findings: [
                {
                  id: "F-SEC-D1",
                  category: "safety_data",
                  severity: "blocker",
                  status: "deferred",
                },
              ],
            },
            {
              step: "build/integration/spec-audit/3",
              verdict: "blocked",
              findings: [
                { id: "F-SEC-W2", category: "safety_data", severity: "blocker", status: "waived" },
              ],
            },
            {
              step: "build/integration/spec-audit/4",
              verdict: "blocked",
              findings: [
                {
                  id: "F-SEC-D2",
                  category: "safety_data",
                  severity: "blocker",
                  status: "deferred",
                },
              ],
            },
            {
              step: "build/integration/spec-audit/5",
              verdict: "approved",
              findings: [{ id: "F-SEC-M", category: "safety_data", severity: "blocker" }],
            },
          ];

          for (const testCase of waivedSafetyCases) {
            const turn = yield* dispatch(testCase.step, auditModel);
            yield* finishSteward(store, agents, runId, turn.turnId, turn, {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: testCase.verdict,
                findings: [...testCase.findings],
              },
            });
            const after = yield* steward.read(runId);
            assert.isUndefined(after.audited);
            assert.deepStrictEqual(after.auditCandidate, { sha: sha1, hasOpenSafety: true });
            assert.include(
              (yield* Effect.flip(sealAttempt())).message,
              "Missing matching test, audit or Git evidence",
            );
            assert.include(
              (yield* Effect.flip(sealAttempt(true))).message,
              "Missing matching test, audit or Git evidence",
            );
          }

          const modelSelfWaivedNonSafety = yield* dispatch(
            "build/integration/spec-audit/6",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            modelSelfWaivedNonSafety.turnId,
            modelSelfWaivedNonSafety,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-NS-W",
                    category: "contract_violation",
                    severity: "blocker",
                    status: "waived",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.include(
            (yield* Effect.flip(sealAttempt())).message,
            "Missing matching test, audit or Git evidence",
          );

          const modelSelfDeferredNonBlocking = yield* dispatch(
            "build/integration/spec-audit/7",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            modelSelfDeferredNonBlocking.turnId,
            modelSelfDeferredNonBlocking,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-ADV-D",
                    category: "advisory",
                    severity: "non_blocking",
                    status: "deferred",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.include(
            (yield* Effect.flip(sealAttempt())).message,
            "Missing matching test, audit or Git evidence",
          );

          const unclosedNonBlockingSafety = yield* dispatch(
            "build/integration/spec-audit/8",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            unclosedNonBlockingSafety.turnId,
            unclosedNonBlockingSafety,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-SEC-NB",
                    category: "safety_data",
                    severity: "non_blocking",
                    status: "open",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);

          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              delete state.openSafetyFindingIds;
            }),
          );
          const approvedTurn = yield* dispatch("build/integration/spec-audit/9", auditModel);
          yield* finishSteward(store, agents, runId, approvedTurn.turnId, approvedTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "approved",
              findings: [
                {
                  id: "F-1",
                  category: "safety_data",
                  severity: "blocker",
                  status: "closed",
                  summary: "Auth guard enforced",
                  evidence: "Verified by auth negative test",
                },
              ],
            },
          });
          assert.strictEqual((yield* steward.read(runId)).audited, sha1);
          assert.isUndefined((yield* steward.read(runId)).auditCandidate);

          const reauditSafetyTurn = yield* dispatch("build/integration/spec-audit/10", auditModel);
          const duringReauditSafety = yield* steward.read(runId);
          assert.isUndefined(duringReauditSafety.audited);
          assert.isUndefined(duringReauditSafety.auditCandidate);
          yield* finishSteward(store, agents, runId, reauditSafetyTurn.turnId, reauditSafetyTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "blocked",
              findings: [
                { id: "F-SEC-RE", category: "safety_data", severity: "blocker", status: "open" },
              ],
            },
          });
          const afterReauditSafety = yield* steward.read(runId);
          assert.isUndefined(afterReauditSafety.audited);
          assert.deepStrictEqual(afterReauditSafety.auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt())).message,
            "Missing matching test, audit or Git evidence",
          );
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          // Omitting the still-open safety finding F-SEC-RE on the same SHA must keep hasOpenSafety=true.
          const omittedSafetyTurn = yield* dispatch("build/integration/spec-audit/11", auditModel);
          yield* finishSteward(store, agents, runId, omittedSafetyTurn.turnId, omittedSafetyTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "blocked",
              findings: [
                {
                  id: "F-NS-1",
                  category: "contract_violation",
                  severity: "blocker",
                  status: "open",
                },
              ],
            },
          });
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });

          // Closing F-SEC-RE with non-empty summary + evidence leaves only the non-safety blocker open.
          const nonSafetyBlockedTurn = yield* dispatch(
            "build/integration/spec-audit/110",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            nonSafetyBlockedTurn.turnId,
            nonSafetyBlockedTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  {
                    id: "F-SEC-RE",
                    category: "safety_data",
                    severity: "blocker",
                    status: "closed",
                    summary: "Verified safe in re-audit",
                    evidence: "security check passed",
                  },
                  {
                    id: "F-NS-1",
                    category: "contract_violation",
                    severity: "blocker",
                    status: "open",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: false,
          });

          const insufficientTurn = yield* dispatch("build/integration/spec-audit/12", auditModel);
          const duringInsufficient = yield* steward.read(runId);
          assert.isUndefined(duringInsufficient.audited);
          assert.isUndefined(duringInsufficient.auditCandidate);
          yield* finishSteward(store, agents, runId, insufficientTurn.turnId, insufficientTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "insufficient_evidence",
              findings: [],
            },
          });
          const afterInsufficient = yield* steward.read(runId);
          assert.isUndefined(afterInsufficient.audited);
          assert.isUndefined(afterInsufficient.auditCandidate);
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          const stoppedAuditTurn = yield* dispatch("build/integration/spec-audit/13", auditModel);
          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              state.audited = sha1;
              state.auditCandidate = { sha: sha1, hasOpenSafety: false };
            }),
          );
          yield* finishSteward(store, agents, runId, stoppedAuditTurn.turnId, stoppedAuditTurn, {
            ending: "stopped",
            detail: "timeout",
            reply: "",
          });
          const afterStoppedAudit = yield* steward.read(runId);
          assert.isUndefined(afterStoppedAudit.audited);
          assert.isUndefined(afterStoppedAudit.auditCandidate);
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          const emptyClosedSafetyTurn = yield* dispatch(
            "build/integration/spec-audit/14",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            emptyClosedSafetyTurn.turnId,
            emptyClosedSafetyTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-SEC-EMPTY",
                    category: "safety_data",
                    severity: "blocker",
                    status: "closed",
                    summary: "",
                    evidence: "",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          const nonBlockingSafetyTurn = yield* dispatch(
            "build/integration/spec-audit/15",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            nonBlockingSafetyTurn.turnId,
            nonBlockingSafetyTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-SEC-NB",
                    category: "safety_data",
                    severity: "non_blocking",
                    status: "open",
                    summary: "Security contract gap",
                    evidence: "Missing token check",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          const historicalSafetyOpenTurn = yield* dispatch(
            "build/integration/spec-audit/16",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            historicalSafetyOpenTurn.turnId,
            historicalSafetyOpenTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  {
                    id: "F-SEC-HIST",
                    category: "safety_data",
                    severity: "blocker",
                    status: "open",
                    summary: "Tenant check missing",
                    evidence: "Bypassable endpoint",
                  },
                ],
              },
            },
          );
          assert.include((yield* steward.read(runId)).knownSafetyFindingIds ?? [], "F-SEC-HIST");

          const disguisedSafetyCloseTurn = yield* dispatch(
            "build/integration/spec-audit/17",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            disguisedSafetyCloseTurn.turnId,
            disguisedSafetyCloseTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [
                  {
                    id: "F-SEC-HIST",
                    category: "advisory",
                    severity: "non_blocking",
                    status: "closed",
                    summary: "",
                    evidence: "",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          const closedIdsOnlySafetyTurn = yield* dispatch(
            "build/integration/spec-audit/18",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            closedIdsOnlySafetyTurn.turnId,
            closedIdsOnlySafetyTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                summary: "All historical safety issues look good now",
                findings: [],
                closedFindingIds: ["F-SEC-HIST"],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt(true))).message,
            "Missing matching test, audit or Git evidence",
          );

          // Blank-id safety finding must persist open state across subsequent empty approved audits on the same SHA.
          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              delete state.openSafetyFindingIds;
            }),
          );
          const blankIdSafetyTurn = yield* dispatch("build/integration/spec-audit/180", auditModel);
          yield* finishSteward(store, agents, runId, blankIdSafetyTurn.turnId, blankIdSafetyTurn, {
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              reviewedCommitSha: sha1,
              verdict: "blocked",
              findings: [
                {
                  id: "   ",
                  category: "safety_data",
                  severity: "blocker",
                  status: "open",
                },
              ],
            },
          });
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          const afterBlankIdEmptyApproved = yield* dispatch(
            "build/integration/spec-audit/181",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            afterBlankIdEmptyApproved.turnId,
            afterBlankIdEmptyApproved,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });

          // Same-round conflicting open + closed-with-proof for the same safety ID must remain open across rounds.
          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              delete state.openSafetyFindingIds;
            }),
          );
          const conflictingDupSafetyTurn = yield* dispatch(
            "build/integration/spec-audit/182",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            conflictingDupSafetyTurn.turnId,
            conflictingDupSafetyTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  {
                    id: "F-SEC-DUP",
                    category: "safety_data",
                    severity: "blocker",
                    status: "open",
                  },
                  {
                    id: "F-SEC-DUP",
                    category: "safety_data",
                    severity: "blocker",
                    status: "closed",
                    summary: "Attempted same-round override",
                    evidence: "conflicting entry",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          const afterDupOmittedApproved = yield* dispatch(
            "build/integration/spec-audit/183",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            afterDupOmittedApproved.turnId,
            afterDupOmittedApproved,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });

          // Order-independent safety conflict: non-safety open entry before safety closed entry for a brand-new ID.
          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              delete state.openSafetyFindingIds;
            }),
          );
          const mixedOrderSafetyTurn = yield* dispatch(
            "build/integration/spec-audit/184",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            mixedOrderSafetyTurn.turnId,
            mixedOrderSafetyTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  {
                    id: "F-SEC-MIXED",
                    category: "contract_violation",
                    severity: "blocker",
                    status: "open",
                  },
                  {
                    id: "F-SEC-MIXED",
                    category: "safety_data",
                    severity: "blocker",
                    status: "closed",
                    summary: "Attempted cross-category override",
                    evidence: "conflicting entry",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });
          const afterMixedOrderEmptyApproved = yield* dispatch(
            "build/integration/spec-audit/185",
            auditModel,
          );
          yield* finishSteward(
            store,
            agents,
            runId,
            afterMixedOrderEmptyApproved.turnId,
            afterMixedOrderEmptyApproved,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "approved",
                findings: [],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: true,
          });

          yield* steward.change(runId, (state) =>
            Effect.sync(() => {
              delete state.openSafetyFindingIds;
            }),
          );
          const hostResolvableTurn = yield* dispatch("build/integration/spec-audit/19", auditModel);
          yield* finishSteward(
            store,
            agents,
            runId,
            hostResolvableTurn.turnId,
            hostResolvableTurn,
            {
              ending: "completed",
              detail: "",
              reply: "",
              output: {
                reviewedCommitSha: sha1,
                verdict: "blocked",
                findings: [
                  {
                    id: "F-NS-FINAL",
                    category: "contract_violation",
                    severity: "blocker",
                    status: "open",
                  },
                ],
              },
            },
          );
          assert.isUndefined((yield* steward.read(runId)).audited);
          assert.deepStrictEqual((yield* steward.read(runId)).auditCandidate, {
            sha: sha1,
            hasOpenSafety: false,
          });
          assert.include(
            (yield* Effect.flip(sealAttempt())).message,
            "Missing matching test, audit or Git evidence",
          );
          assert.isTrue(yield* sealAttempt(true));
          const final = yield* steward.read(runId);
          assert.strictEqual(final.phase, "delivered");
          assert.strictEqual(final.sealed, sha1);
        }),
      );
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.effect(
  "R02: development stopwatch pauses across human waits and worktree launch failures consume zero budget or clock",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const runId = "r02-stopwatch-env";
        const workflow = "chief-steward";
        const project = "/srv/demo-r02";
        const baseStep = "build/slice/s1/implement/1";
        const coderModel = { instanceId: "inst-1", model: "gpt-6.3-astra" };
        const providers = [
          {
            instanceId: ProviderInstanceId.make("inst-1"),
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          },
        ];
        const minute = 60_000;

        yield* store.runStarted({
          runId,
          workflow,
          version: 5,
          engineTag: "chief-steward@5",
          idempotencyKey: runId,
          input: { project },
        });

        let failMode: "none" | "worktree" = "none";
        let launches = 0;
        const agents: WorkflowAgents["Service"] = {
          stewardContext: () =>
            Effect.succeed({
              projectRoot: project,
              fallback: coderModel,
              providers,
            }),
          start: () => {
            if (failMode === "worktree") {
              return Effect.fail(
                new WorkflowAgentError({
                  reason: "Failed to create worktree: fatal: not a git repository",
                }),
              );
            }
            launches += 1;
            return Effect.succeed({
              threadId: `thread-${launches}`,
              turnId: `turn-${launches}`,
            });
          },
          result: () => Effect.never,
          interrupt: () => Effect.succeed("ended"),
        };

        const firstTurn = yield* startSteward(
          store,
          agents,
          {
            key: `${runId}/${baseStep}/0`,
            origin: { runId, workflow, step: baseStep },
            project,
            title: "s1 implement",
            prompt: "implement s1",
            outputSchema: undefined,
            model: coderModel,
            environment: undefined,
            thread: undefined,
            launch: { workspace: { type: "worktree", baseRef: "HEAD" } },
          },
          undefined,
          45 * minute,
        );
        assert.strictEqual(launches, 1);

        // 30 minutes of active coding
        yield* TestClock.adjust("30 minutes");

        // Enter non-agent waiting state (pauses active development stopwatch)
        yield* store.runStatus(runId, "waiting", "recover/build/1");
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            const d = state.dispatches[`${runId}/${baseStep}/0`];
            if (d) d.finished = true;
            state.phase = "awaiting_human";
          }),
        );

        // Simulate 302 minutes (> 2h hard cap!) waiting on a human / environment fix
        yield* TestClock.adjust("302 minutes");
        const nowAfterWait = yield* Clock.currentTimeMillis;
        const pausedState = yield* store.steward.read(runId);
        const pausedClock = pausedState.development![baseStep]!;
        assert.isUndefined(pausedClock.activeStartedAt);
        assert.strictEqual(activeDevelopmentElapsedMs(pausedClock, nowAfterWait), 30 * minute);
        assert.strictEqual(
          developmentRemainingCapMs(pausedClock, nowAfterWait, 120 * minute),
          90 * minute,
        );

        // Resume and hit a worktree environment launch failure on retry
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            state.phase = "running";
          }),
        );
        const settled = yield* settleTurn(
          {
            agent: {
              step: baseStep,
              turn: firstTurn,
              startedAt: pausedClock.startedAt,
              timeoutMs: 45 * minute,
              development: baseStep,
              owesOutput: false,
              onFailure: "return",
            },
          },
          { store, runId },
        ).pipe(
          Effect.provideService(WorkflowAgents, {
            ...agents,
            result: () => Effect.succeed({ ending: "completed", detail: "", reply: "resumed" }),
            interrupt: () => Effect.die("The paused interval must not interrupt this turn"),
          }),
        );
        assert.deepStrictEqual(settled, {
          result: { ending: "completed", detail: "", reply: "resumed" },
        });
        const resumedClock = (yield* store.steward.read(runId)).development?.[baseStep];
        assert.strictEqual(resumedClock?.deadline, nowAfterWait + 15 * minute);
        assert.strictEqual(resumedClock?.activeStartedAt, nowAfterWait);
        failMode = "worktree";
        const envErr = yield* Effect.flip(
          startSteward(
            store,
            agents,
            {
              key: `${runId}/${baseStep}/retry/1/0`,
              origin: { runId, workflow, step: `${baseStep}/retry/1` },
              project,
              title: "s1 retry env fail",
              prompt: "retry s1",
              outputSchema: undefined,
              model: coderModel,
              environment: undefined,
              thread: undefined,
              launch: { workspace: { type: "worktree", baseRef: "HEAD" } },
            },
            undefined,
            45 * minute,
          ),
        );
        assert.include(envErr.message, "Failed to create worktree");

        const afterEnvFail = yield* store.steward.read(runId);
        assert.strictEqual(afterEnvFail.spent, 0);
        assert.deepStrictEqual(afterEnvFail.retries, {});
        assert.strictEqual(afterEnvFail.phase, "awaiting_human");
        assert.isUndefined(afterEnvFail.development![baseStep]!.activeStartedAt);
        assert.strictEqual(
          activeDevelopmentElapsedMs(afterEnvFail.development![baseStep]!, nowAfterWait),
          30 * minute,
        );

        // Fix environment and resume: must NOT trip STEWARD_DEVELOPMENT_LIMIT despite 332m wall-clock
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            state.phase = "running";
          }),
        );
        failMode = "none";
        const recoveredTurn = yield* startSteward(
          store,
          agents,
          {
            key: `${runId}/${baseStep}/retry/2/0`,
            origin: { runId, workflow, step: `${baseStep}/retry/2` },
            project,
            title: "s1 retry recovered",
            prompt: "retry s1 after env fix",
            outputSchema: undefined,
            model: coderModel,
            environment: undefined,
            thread: undefined,
            launch: { workspace: { type: "worktree", baseRef: "HEAD" } },
          },
          undefined,
          45 * minute,
        );
        assert.strictEqual(recoveredTurn.threadId, "thread-2");
        assert.strictEqual(launches, 2);
        assert.strictEqual(firstTurn.threadId, "thread-1");
        const resumedState = yield* store.steward.read(runId);
        assert.strictEqual(resumedState.spent, 1);
        assert.strictEqual(resumedState.development![baseStep]!.activeStartedAt, nowAfterWait);
        assert.strictEqual(
          developmentRemainingCapMs(
            resumedState.development![baseStep]!,
            nowAfterWait,
            120 * minute,
          ),
          90 * minute,
        );
      }),
    ),
);

it.live(
  "R09: recordHostVerify verifies real clean Git SHA on disk and canSeal rejects stale SHA or open safety obligations",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steward-r09-" });
      const project = path.join(home, "repo");
      const wt = path.join(home, "wt-v5");
      const branch = "chief-steward/v5-r09";
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args, cwd, timeout: "10 seconds" }).pipe(
          Effect.map((r) => r.stdout.trim()),
          Effect.orDie,
        );

      yield* fs.makeDirectory(project, { recursive: true });
      yield* git(project, "init", "-b", "main");
      yield* git(project, "config", "user.name", "T3 Test");
      yield* git(project, "config", "user.email", "t3@example.com");
      yield* fs.writeFileString(path.join(project, "app.ts"), "export const v = 0;\n");
      yield* git(project, "add", ".");
      yield* git(project, "commit", "-m", "init");
      const baseSha = yield* git(project, "rev-parse", "HEAD");
      yield* git(project, "worktree", "add", "-b", branch, wt, baseSha);

      yield* fs.writeFileString(path.join(wt, "app.ts"), "export const v = 1;\n");
      yield* git(wt, "add", ".");
      yield* git(wt, "commit", "-m", "slice 1");
      const sha1 = yield* git(wt, "rev-parse", "HEAD");

      const realProjectRoot = yield* fs.realPath(project).pipe(Effect.orDie);
      const realWt = yield* fs.realPath(wt).pipe(Effect.orDie);

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          const runId = "r09-host-verify-seal";
          yield* store.runStarted({
            runId,
            workflow: "chief-steward",
            version: 5,
            engineTag: "chief-steward@5",
            idempotencyKey: runId,
            input: { project: realProjectRoot },
          });
          yield* store.steward.change(runId, (state) =>
            Effect.sync(() => {
              state.workspace = {
                worktreePath: realWt,
                branch,
                projectRoot: realProjectRoot,
                cleanSha: sha1,
              };
            }),
          );

          // Dirty worktree must be rejected by recordHostVerifySteward
          yield* fs.writeFileString(path.join(realWt, "dirty.txt"), "uncommitted\n");
          const dirtyErr = yield* Effect.flip(
            recordHostVerifySteward(store, runId, {
              op: "recordHostVerify",
              sha: sha1,
              worktreePath: realWt,
              obligationsVerified: true,
              openSafetyObligationIds: [],
            }),
          );
          assert.include(
            dirtyErr.message,
            "Host verification Git snapshot mismatch or dirty worktree",
          );
          yield* fs.remove(path.join(realWt, "dirty.txt"));

          // Wrong SHA must be rejected
          const wrongShaErr = yield* Effect.flip(
            recordHostVerifySteward(store, runId, {
              op: "recordHostVerify",
              sha: baseSha,
              worktreePath: realWt,
              obligationsVerified: true,
              openSafetyObligationIds: [],
            }),
          );
          assert.include(
            wrongShaErr.message,
            "Host verification Git snapshot mismatch or dirty worktree",
          );

          // Clean sha1 succeeds
          const ok1 = yield* recordHostVerifySteward(store, runId, {
            op: "recordHostVerify",
            sha: sha1,
            worktreePath: realWt,
            obligationsVerified: true,
            verifiedObligationIds: ["OBL-1"],
            openSafetyObligationIds: [],
          });
          assert.isTrue(ok1);
          const afterSha1 = yield* store.steward.read(runId);
          assert.strictEqual(afterSha1.tested, sha1);
          assert.strictEqual(afterSha1.hostVerified?.sha, sha1);

          // Commit sha2: sha1 host verification is now stale and must NOT seal sha2
          yield* fs.writeFileString(path.join(realWt, "app.ts"), "export const v = 2;\n");
          yield* git(realWt, "add", ".");
          yield* git(realWt, "commit", "-m", "final integration fix");
          const sha2 = yield* git(realWt, "rev-parse", "HEAD");
          assert.notStrictEqual(sha2, sha1);

          yield* store.steward.change(runId, (state) =>
            Effect.sync(() => {
              state.workspace = {
                worktreePath: realWt,
                branch,
                projectRoot: realProjectRoot,
                cleanSha: sha2,
              };
              state.audited = sha2;
              state.phase = "running";
            }),
          );
          const staleSealReq = {
            op: "seal" as const,
            sha: sha2,
            runtimeSha: sha2,
            auditSha: sha2,
            worktreePath: realWt,
            requireHostVerify: true,
            obligationsSha: sha2,
            allObligationsPassed: true,
          };
          assert.isFalse(
            canSeal({ ...(yield* store.steward.read(runId)), phase: "signing" }, staleSealReq),
          );
          const staleSealed = yield* Effect.flip(sealSteward(store, runId, staleSealReq));
          assert.include(staleSealed.message, "Missing matching test, audit or Git evidence");

          // Record host verification on sha2 with an open safety obligation -> canSeal MUST still block
          yield* store.steward.change(runId, (state) =>
            Effect.sync(() => {
              state.phase = "running";
            }),
          );
          yield* recordHostVerifySteward(store, runId, {
            op: "recordHostVerify",
            sha: sha2,
            worktreePath: realWt,
            obligationsVerified: true,
            verifiedObligationIds: ["OBL-1"],
            openSafetyObligationIds: ["OBL-SEC-1"],
          });
          yield* store.steward.change(runId, (state) =>
            Effect.sync(() => {
              state.audited = sha2;
            }),
          );
          assert.isFalse(
            canSeal({ ...(yield* store.steward.read(runId)), phase: "signing" }, staleSealReq),
          );
          const blockedSafety = yield* Effect.flip(sealSteward(store, runId, staleSealReq));
          assert.include(blockedSafety.message, "Missing matching test, audit or Git evidence");

          // Re-verify sha2 with zero open safety obligations -> atomic seal succeeds
          yield* recordHostVerifySteward(store, runId, {
            op: "recordHostVerify",
            sha: sha2,
            worktreePath: realWt,
            obligationsVerified: true,
            verifiedObligationIds: ["OBL-1", "OBL-SEC-1"],
            openSafetyObligationIds: [],
          });
          yield* store.steward.change(runId, (state) =>
            Effect.sync(() => {
              state.audited = sha2;
            }),
          );
          assert.isTrue(
            canSeal({ ...(yield* store.steward.read(runId)), phase: "signing" }, staleSealReq),
          );
          assert.isTrue(yield* sealSteward(store, runId, staleSealReq));
          const delivered = yield* store.steward.read(runId);
          assert.strictEqual(delivered.phase, "delivered");
          assert.strictEqual(delivered.sealed, sha2);
        }),
      );
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.effect("keeps new runs in start order when the list and watch share a timestamp", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const runId of ["run-a", "run-c", "run-b"]) {
        yield* store.runStarted({
          runId,
          workflow: "batch",
          version: 1,
          engineTag: "batch@1",
          idempotencyKey: runId,
          input: {},
        });
      }
      for (const mode of [undefined, "preview"] as const) {
        const listed = yield* store.runs(undefined, mode);
        assert.strictEqual(new Set(listed.map((run) => run.started_at)).size, 1);
        assert.deepStrictEqual(
          listed.map((run) => run.run_id),
          ["run-b", "run-c", "run-a"],
        );
      }
    }),
  ),
);
