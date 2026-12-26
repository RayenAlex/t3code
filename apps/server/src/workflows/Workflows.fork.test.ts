import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { step, wait, workflow, type WorkflowDefinition } from "./workflow.ts";
import { type AgentResult, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/133_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/192_WorkflowStepMessage.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import {
  Issue,
  PullRequest,
  pullRequestReferenceOf,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { agent } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import StewardControlMigration from "../persistence/Migrations/141_StewardControl.ts";
import WorkflowRunDefinitionDigestMigration from "../persistence/Migrations/154_WorkflowRunDefinitionDigest.ts";
import * as ProcessRunner from "../processRunner.ts";

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  agentService: (agents: ReturnType<typeof fakeAgents>) => WorkflowAgents["Service"] = (agents) =>
    agents.service,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflows-" });
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* sql`PRAGMA synchronous = NORMAL;`;
    }),
  ).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") })),
  );
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(StewardControlMigration),
      Effect.andThen(WorkflowRunDefinitionDigestMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );
  const agents = fakeAgents();
  const forge = fakeForge();
  const engineOf = (registered: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agentService(agents))),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  const clock = yield* Latch.make(true);
  const boot = <A, E>(
    use: Effect.Effect<A, E, Workflows.Workflows>,
    registered: ReadonlyArray<WorkflowDefinition> = [],
  ) =>
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(Effect.provide(use, engineOf(registered))),
          Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
        ),
      ),
    );
  return { boot, database, clock };
});

const once = { retry: { times: 0 } } as const;

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
  }> = [];
  let threads = 0;
  let refusals = 0;
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const unstartable = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          // The engine's own setting for reading integers must not reach what a step calls.
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          if (input.project === "nowhere" || unstartable.delete(input.key)) {
            return yield* new WorkflowAgentError({ reason: "No project is registered there." });
          }
          yield* Deferred.succeed(turn(input.key).started, input);
          // As the threads do: the issue a thread is linked to is what its step touched.
          if (input.issue !== undefined && "url" in input.issue) {
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          }
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const once = (keys: Set<string>) =>
          [...keys].some((key) => started.turnId.endsWith(`/${key}`) && keys.delete(key));
        if (once(unreadable)) {
          return Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }));
        }
        return once(unanswered) ? Effect.never : Deferred.await(turn(started.turnId).ended);
      },
      // Counted per try, so a retry of the same stop uses up a refusal too.
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          }
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    interrupted,
    /** The next read of a turn with this key fails. */
    unreadableResult: (key: string) => {
      unreadable.add(key);
    },
    /** The next read of a turn with this key never answers, as one that is waited past. */
    unansweredResult: (key: string) => {
      unanswered.add(key);
    },
    /** The turn of `runId` with this key cannot be started. */
    unstartable: (runId: string, key: string) => {
      unstartable.add(`${runId}/${key}`);
    },
    /** Turns down the next `count` stops. */
    refuseStops: (count: number) => {
      refusals = count;
    },
    /** The turn of `runId` with this key, once it has been started. */
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );

const fakeForge = () => {
  const open: Array<Issue> = [];
  const unreadableIssueScopes = new Set<string>();
  const openPullRequests: Array<PullRequest> = [];
  const unreadablePullRequestRepositories = new Set<string>();
  const asked: Array<Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]> = [];
  const comments: Array<string> = [];
  const listIssuePage = (query: Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]) =>
    asTheServerReads(() => {
      asked.push(query);
      let incomplete = false;
      const entries: Array<Issue> = [];
      for (const issue of open) {
        if (unreadableIssueScopes.has(issue.scope)) {
          incomplete = true;
          continue;
        }
        entries.push(issue);
      }
      return { entries, incomplete };
    });
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    unreadableIssueScopes,
    openPullRequests,
    unreadablePullRequestRepositories,
    asked,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        // As the hosts list them: most recently updated first, a page at a time.
        listPage: (query) =>
          asTheServerReads(() => {
            const entries: Array<PullRequest> = [];
            const cursors: Record<string, string> = {};
            let incomplete = false;
            for (const repository of new Set(openPullRequests.map((pr) => pr.repository))) {
              if (query.cursors !== undefined && !(repository in query.cursors)) continue;
              if (unreadablePullRequestRepositories.has(repository)) {
                incomplete = true;
                continue;
              }
              const from = Number(query.cursors?.[repository] ?? 0);
              const to = from + (query.limit ?? 30);
              const sorted = openPullRequests
                .filter((pr) => pr.repository === repository)
                .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
              entries.push(...sorted.slice(from, to));
              if (to < sorted.length) cursors[repository] = String(to);
            }
            return {
              entries: entries.toSorted(
                (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
              ),
              localSearchHosts: new Set(["github.com"]),
              cursors: Object.keys(cursors).length > 0 ? cursors : undefined,
              incomplete,
            };
          }),
        // Only what a wait looks at; the rest of a pull request is the host's business.
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: (query) => Effect.map(listIssuePage(query), (page) => page.entries),
        listPage: listIssuePage,
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);

it.effect(
  "WorkflowEngine storeSetCas and storeDeleteCas enforce non-reusable UUID etag CAS and prevent delete-recreate ABA",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const key = "prd-discussion/roles/architect";
          const legacyKey = "prd-discussion/release-state/run-1";

          // Legacy non-CAS write stays readable with etag: null and fails closed on CAS mutation.
          yield* workflows.storeSet(legacyKey, { state: "checking" });
          const created = yield* workflows.storeSetCas(
            key,
            { name: "Architect", version: 1 },
            null,
          );
          assert.equal(created.status, "updated");
          if (created.status !== "updated") return;
          assert.isAbove(created.etag.length, 0);

          const listed = yield* workflows.stored("prd-discussion/");
          assert.deepStrictEqual(listed, [
            { key: legacyKey, value: { state: "checking" }, etag: null },
            { key, value: { name: "Architect", version: 1 }, etag: created.etag },
          ]);

          // Concurrent CAS update competition: exactly 1 succeeds, others receive conflict with fresh etag.
          const races = yield* Effect.all(
            Array.from({ length: 5 }, (_, index) =>
              workflows.storeSetCas(key, { name: `Architect-${index}`, version: 2 }, created.etag),
            ),
            { concurrency: "unbounded" },
          );
          const winners = races.filter((result) => result.status === "updated");
          const conflicts = races.filter((result) => result.status === "conflict");
          assert.equal(winners.length, 1);
          assert.equal(conflicts.length, 4);
          const winner = winners[0]!;
          assert.notEqual(winner.etag, created.etag);
          for (const conflict of conflicts) {
            assert.equal(conflict.currentEtag, winner.etag);
            assert.deepStrictEqual(conflict.currentValue, winner.value);
          }

          // Delete -> recreate -> stale client holding pre-delete etag cannot overwrite or delete (ABA).
          assert.deepStrictEqual(yield* workflows.storeDeleteCas(key, winner.etag), {
            status: "deleted",
            key,
          });
          const recreated = yield* workflows.storeSetCas(
            key,
            { name: "Recreated Architect", version: 1 },
            null,
          );
          assert.equal(recreated.status, "updated");
          if (recreated.status !== "updated") return;
          assert.notEqual(recreated.etag, created.etag);
          assert.notEqual(recreated.etag, winner.etag);

          const staleWrite = yield* workflows.storeSetCas(
            key,
            { name: "Stale ABA Writer" },
            winner.etag,
          );
          assert.deepStrictEqual(staleWrite, {
            status: "conflict",
            key,
            currentEtag: recreated.etag,
            currentValue: { name: "Recreated Architect", version: 1 },
          });
          const staleDelete = yield* workflows.storeDeleteCas(key, winner.etag);
          assert.deepStrictEqual(staleDelete, {
            status: "conflict",
            key,
            currentEtag: recreated.etag,
            currentValue: { name: "Recreated Architect", version: 1 },
          });

          // CLI / direct path can still read arbitrary prefixes while Workflows.off refuses CAS ops.
          yield* workflows.storeSet("cli-only/flag", { enabled: true });
          assert.deepStrictEqual(yield* workflows.stored("cli-only/"), [
            { key: "cli-only/flag", value: { enabled: true }, etag: null },
          ]);
          const offRefused = yield* Workflows.off.storeSetCas(key, {}, null).pipe(Effect.flip);
          assert.equal(offRefused._tag, "WorkflowInputError");
        }),
        [],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "WorkflowEngine signalActiveRun checks ownership and terminal state atomically and commits before waking",
  () =>
    Effect.gen(function* () {
      const timeline = yield* Ref.make<Array<string>>([]);
      const allowSecondWait = yield* Deferred.make<void>();
      const Interjection = Schema.Struct({ text: Schema.String });
      const prdWorkflow = workflow(
        "prd-discussion",
        {
          version: 1,
          payload: Schema.Struct({ mode: Schema.Literals(["wait-now", "wait-later"]) }),
          returns: Schema.Struct({ received: Schema.String }),
        },
        (payload, run) =>
          Effect.gen(function* () {
            const channel = `prd-discussion:interject:${run.id}`;
            if (payload.mode === "wait-later") {
              yield* step(
                "hold-before-wait",
                { returns: Schema.Null },
                Deferred.await(allowSecondWait).pipe(Effect.as(null)),
              );
            }
            const incoming = yield* wait("drain/1", {
              channel,
              returns: Interjection,
            });
            yield* step(
              "record-woken",
              { returns: Schema.Null },
              Ref.update(timeline, (all) => [...all, `woken:${run.id}`]).pipe(Effect.as(null)),
            );
            return { received: Option.isSome(incoming) ? incoming.value.text : "" };
          }),
      );
      const otherWorkflow = workflow(
        "other-wf",
        { version: 1, payload: Schema.Struct({}), returns: Schema.Null },
        () =>
          Effect.gen(function* () {
            yield* wait("hold", { returns: Schema.Null });
            return null;
          }),
      );

      const trackedStore = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (inner) =>
          WorkflowStore.WorkflowStore.of({
            ...inner,
            waitSignalledIfActive: (...args) =>
              inner
                .waitSignalledIfActive(...args)
                .pipe(
                  Effect.tap((result) =>
                    result.outcome === "claimed"
                      ? Ref.update(timeline, (all) => [...all, `committed:${args[0]}`])
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );

      const { boot, database } = yield* harness(trackedStore);
      const countMail = (signalId: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows =
            yield* sql`SELECT signal_id FROM workflow_mail WHERE signal_id = ${signalId}`;
          return rows.length;
        }).pipe(Effect.provide(database));

      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;

          // 1. Active wait: delivered once, committed strictly before wake resumes workflow.
          const { runId: liveRunId } = yield* workflows.start(
            "prd-discussion",
            { mode: "wait-now" },
            { idempotencyKey: "live-1" },
          );
          yield* workflows.waitFor(liveRunId, status("waiting"));

          const delivered = yield* workflows.signalActiveRun(
            liveRunId,
            "prd-discussion",
            `prd-discussion:interject:${liveRunId}`,
            { text: "focus on auth" },
            { id: "msg-1" },
          );
          assert.equal(delivered, "delivered");

          const finished = yield* workflows.waitFor(liveRunId, status("completed"));
          assert.deepStrictEqual(finished.result, { received: "focus on auth" });
          const events = yield* Ref.get(timeline);
          assert.deepStrictEqual(
            events.filter((entry) => entry.endsWith(`:${liveRunId}`)),
            [`committed:${liveRunId}`, `woken:${liveRunId}`],
          );

          // 2. Ended run rejects new signals and writes zero rows to workflow_mail.
          const endedErr = yield* workflows
            .signalActiveRun(
              liveRunId,
              "prd-discussion",
              `prd-discussion:interject:${liveRunId}`,
              { text: "too late" },
              { id: "msg-after-end" },
            )
            .pipe(Effect.flip);
          assert.equal(endedErr._tag, "WorkflowInputError");
          assert.equal(yield* countMail("msg-after-end"), 0);

          // 3. Unknown runId and wrong workflow run are rejected.
          const missingErr = yield* workflows
            .signalActiveRun(
              "non-existent-run",
              "prd-discussion",
              "prd-discussion:interject:non-existent-run",
              { text: "hi" },
              { id: "msg-missing" },
            )
            .pipe(Effect.flip);
          assert.equal(missingErr._tag, "WorkflowRunNotFoundError");

          const { runId: otherRunId } = yield* workflows.start(
            "other-wf",
            {},
            { idempotencyKey: "other-1" },
          );
          yield* workflows.waitFor(otherRunId, status("waiting"));
          const wrongWfErr = yield* workflows
            .signalActiveRun(
              otherRunId,
              "prd-discussion",
              `prd-discussion:interject:${otherRunId}`,
              { text: "cross-wf" },
              { id: "msg-cross-wf" },
            )
            .pipe(Effect.flip);
          assert.equal(wrongWfErr._tag, "WorkflowInputError");

          // 4. Active run before wait opens: buffers cleanly, retries are idempotent, then delivers when wait opens.
          const { runId: bufferedRunId } = yield* workflows.start(
            "prd-discussion",
            { mode: "wait-later" },
            { idempotencyKey: "buf-1" },
          );
          const buffered = yield* workflows.signalActiveRun(
            bufferedRunId,
            "prd-discussion",
            `prd-discussion:interject:${bufferedRunId}`,
            { text: "buffered note" },
            { id: "msg-buffered" },
          );
          assert.equal(buffered, "buffered");
          yield* Deferred.succeed(allowSecondWait, undefined);
          const bufferedDone = yield* workflows.waitFor(bufferedRunId, status("completed"));
          assert.deepStrictEqual(bufferedDone.result, { received: "buffered note" });

          // 5. Concurrent race between signalActiveRun and cancel: no post-cancel mail leak.
          const { runId: cancelRaceId } = yield* workflows.start(
            "prd-discussion",
            { mode: "wait-now" },
            { idempotencyKey: "cancel-race-1" },
          );
          yield* workflows.waitFor(cancelRaceId, status("waiting"));
          const [signalOutcome] = yield* Effect.all(
            [
              workflows
                .signalActiveRun(
                  cancelRaceId,
                  "prd-discussion",
                  `prd-discussion:interject:${cancelRaceId}`,
                  { text: "race-cancel" },
                  { id: "msg-cancel-race" },
                )
                .pipe(Effect.exit),
              workflows.cancel(cancelRaceId, "user cancelled"),
            ],
            { concurrency: "unbounded" },
          );
          if (Exit.isFailure(signalOutcome)) {
            assert.equal(yield* countMail("msg-cancel-race"), 0);
          } else {
            assert.include(["delivered", "buffered"], signalOutcome.value);
          }
        }),
        [prdWorkflow, otherWorkflow],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "chief-steward@3 applies a bounded managed default quiet window for receipts while preserving explicit overrides and non-v3 semantics",
  () =>
    Effect.gen(function* () {
      const coderModel = { instanceId: "codex", model: "gpt-6.3-astra" };
      const auditorModel = { instanceId: "claude", model: "claude-opus-5-5" };
      const Receipt = Schema.Struct({ commitSha: Schema.String });
      const auditSeeded = yield* Deferred.make<void>();
      const auditStarted = yield* Deferred.make<void>();
      const recordedQuietMs = new Map<string, number | undefined>();
      const starts = new Map<string, Started>();
      const owners = new Map<string, Started>();
      const reminderStarted = yield* Deferred.make<void>();
      const reminders: Started[] = [];
      let rebooted = false;
      const coding = yield* Deferred.make<void>();
      const reviewed = yield* Deferred.make<void>();
      let developmentReviews = 0;
      let restored = false;

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const tempHome = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-steward-audit-" }),
      );
      const repoDir = path.join(tempHome, "repo");
      const auditWtDir = path.join(tempHome, "wt");
      yield* fs.makeDirectory(repoDir);
      const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
        const out = yield* runner.run({ cwd, command: "git", args });
        assert.strictEqual(out.code, 0, out.stderr);
        return out.stdout.trim();
      });
      yield* git(repoDir, "init", "-b", "main");
      yield* git(
        repoDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      const auditSha = yield* git(repoDir, "rev-parse", "HEAD");
      yield* git(repoDir, "worktree", "add", "-b", "chief-steward/test", auditWtDir, auditSha);
      const delayedBehavior = new Map<
        string,
        { readonly delayMs?: number; readonly output?: Schema.Json; readonly hang?: boolean }
      >();
      const behaviorByTurn = new Map<
        string,
        { readonly delayMs?: number; readonly output?: Schema.Json; readonly hang?: boolean }
      >();

      const stewardV3 = workflow(
        "chief-steward",
        {
          version: 3,
          payload: Schema.Struct({
            project: Schema.String,
            caseId: Schema.String,
            step: Schema.String,
            candidates: Schema.optional(
              Schema.Array(
                Schema.Struct({
                  model: Schema.String,
                  instanceId: Schema.String,
                }),
              ),
            ),
            timeout: Schema.optional(Schema.Literals(["30 minutes", "45 minutes", "20 seconds"])),
            quiet: Schema.optional(Schema.Literals(["10 seconds", "0 seconds"])),
            omitReturns: Schema.optional(Schema.Boolean),
            waitForSeed: Schema.optional(Schema.Boolean),
          }),
          returns: Schema.Struct({
            outcome: Schema.String,
            commitSha: Schema.optional(Schema.String),
            reason: Schema.optional(Schema.String),
          }),
        },
        (payload) =>
          Effect.gen(function* () {
            if (payload.waitForSeed === true) {
              yield* step(
                "await-seed",
                { returns: Schema.Null, ...once },
                Deferred.await(auditSeeded).pipe(Effect.as(null)),
              );
            }
            const isBuild = payload.step.startsWith("build/");
            const isAudit = payload.step.startsWith("build/spec-audit/");
            const baseOptions = {
              brief: payload.caseId,
              project: payload.project,
              model: isAudit ? auditorModel : coderModel,
              ...(isBuild ? { workspace: { type: "worktree" as const, baseRef: "HEAD" } } : {}),
              ...(payload.timeout === undefined ? {} : { timeout: payload.timeout }),
              ...(payload.quiet === undefined ? {} : { quiet: payload.quiet }),
            };
            const res =
              payload.omitReturns === true
                ? yield* agent.try(payload.step, baseOptions)
                : yield* agent.try(payload.step, { ...baseOptions, returns: Receipt });
            if (res.outcome === "done") {
              return {
                outcome: "done",
                ...(typeof res.value === "object" && res.value !== null && "commitSha" in res.value
                  ? { commitSha: String(res.value.commitSha) }
                  : {}),
              };
            }
            return { outcome: "failed", reason: res.reason };
          }),
      );

      const stewardV2 = workflow(
        "chief-steward",
        {
          version: 2,
          payload: Schema.Struct({ project: Schema.String, caseId: Schema.String }),
          returns: Schema.String,
        },
        (payload) =>
          Effect.map(
            agent.try("build/implement/1", {
              brief: payload.caseId,
              project: payload.project,
              returns: Receipt,
            }),
            (res) => (res.outcome === "done" ? res.value.commitSha : res.reason),
          ),
      );

      const generalWf = workflow(
        "general-receipt",
        {
          version: 1,
          payload: Schema.Struct({ project: Schema.String, caseId: Schema.String }),
          returns: Schema.String,
        },
        (payload) =>
          Effect.map(
            agent.try("work", {
              brief: payload.caseId,
              project: payload.project,
              returns: Receipt,
            }),
            (res) => (res.outcome === "done" ? res.value.commitSha : res.reason),
          ),
      );

      const { boot, database, clock } = yield* harness(undefined, ({ service }) => ({
        ...service,
        stewardProgress: (turn) =>
          Effect.gen(function* () {
            assert.strictEqual(starts.get(turn.turnId)?.prompt, "resume-development");
            developmentReviews++;
            yield* Deferred.succeed(reviewed, undefined);
            return "progress" as const;
          }),
        start: (input) =>
          Effect.tap(service.start(input), (turn) =>
            Effect.gen(function* () {
              starts.set(turn.turnId, input);
              owners.set(turn.threadId, input);
              if (input.stewardReminderFor) reminders.push(input);
              const behavior = delayedBehavior.get(input.prompt);
              if (behavior !== undefined) {
                behaviorByTurn.set(turn.turnId, behavior);
              }
              if (input.prompt === "v3-audit") {
                yield* Deferred.succeed(auditStarted, undefined);
              }
            }),
          ),
        stewardContext: (project, thread) =>
          Effect.succeed({
            projectRoot: project,
            fallback: coderModel,
            ...(thread && owners.has(thread)
              ? {
                  threadRunId: owners.get(thread)!.origin.runId,
                  threadModel: owners.get(thread)!.model ?? coderModel,
                  threadActive: false,
                }
              : {}),
            providers: [
              {
                instanceId: ProviderInstanceId.make(coderModel.instanceId),
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-12-14T00:00:00.000Z",
                models: [
                  {
                    slug: coderModel.model,
                    name: coderModel.model,
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                slashCommands: [],
                skills: [],
              },
              {
                instanceId: ProviderInstanceId.make(auditorModel.instanceId),
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-12-14T00:00:00.000Z",
                models: [
                  {
                    slug: auditorModel.model,
                    name: auditorModel.model,
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          }),
        result: (turn, options) =>
          Effect.gen(function* () {
            const quietMs =
              options?.quiet === undefined ? undefined : Duration.toMillis(options.quiet);
            if (!recordedQuietMs.has(turn.turnId)) {
              recordedQuietMs.set(turn.turnId, quietMs);
            }
            const call = starts.get(turn.turnId);
            if (call?.prompt === "resume-development") {
              if (!restored) {
                yield* Deferred.succeed(coding, undefined);
                return yield* Effect.never;
              }
              yield* Effect.sleep("1 minute");
              return {
                ending: "completed" as const,
                output: { commitSha: "continued" },
                reply: "",
                detail: "",
              };
            }
            if (call?.stewardReminderFor) {
              assert.isTrue(options?.dynamicQuiet);
              if (!rebooted) {
                yield* Deferred.succeed(reminderStarted, undefined);
                return yield* Effect.never;
              }
              return {
                ending: "completed" as const,
                detail: "",
                reply: "",
                output: { commitSha: "recovered" },
              };
            }
            if (call?.prompt.startsWith("provider-")) {
              if (call.model?.instanceId === auditorModel.instanceId) {
                return {
                  ending: "completed" as const,
                  detail: "",
                  reply: "",
                  output: { commitSha: "alternate" },
                };
              }
              const detail =
                call.prompt === "provider-down" ? "Service unavailable (503)" : "quota exceeded";
              return {
                ending: "failed" as const,
                detail,
                reply: "",
                ...(call.prompt !== "provider-unknown"
                  ? {
                      providerFailure:
                        call.prompt === "provider-down"
                          ? ("unavailable" as const)
                          : ("quota" as const),
                    }
                  : {}),
              };
            }
            const behavior = behaviorByTurn.get(turn.turnId);
            if (behavior === undefined) {
              return { ending: "completed" as const, detail: "", reply: "ok" };
            }
            if (behavior.hang) {
              return yield* Effect.never;
            }
            if (quietMs === undefined) {
              return { ending: "completed" as const, detail: "", reply: "ended without output" };
            }
            const delayMs = behavior.delayMs;
            if (delayMs !== undefined && behavior.output !== undefined && delayMs <= quietMs) {
              yield* Effect.sleep(Duration.millis(delayMs));
              return {
                ending: "completed" as const,
                detail: "",
                reply: "submitted on follow-up turn",
                output: behavior.output,
              };
            }
            yield* Effect.sleep(Duration.millis(quietMs));
            return {
              ending: "completed" as const,
              detail: "",
              reply: "quiet elapsed",
              output: undefined,
            };
          }),
      }));

      const waitCompleted = (workflows: Workflows.Workflows["Service"], runId: string) =>
        Effect.gen(function* () {
          const settled = yield* workflows.waitFor(runId, status("completed", "paused"));
          assert.strictEqual(
            settled.status,
            "completed",
            `run ${runId} paused unexpectedly: ${settled.detail ?? ""}`,
          );
          return settled;
        });

      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;

          delayedBehavior.set("v3-delayed", { delayMs: 48_000, output: { commitSha: "abc1234" } });
          const delayed = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-delayed",
              step: "build/implement/1",
              timeout: "30 minutes",
            },
            { version: 3, idempotencyKey: "v3-delayed" },
          );
          const delayedKey = `${delayed.runId}/build/implement/1/0`;
          const delayedDone = yield* waitCompleted(workflows, delayed.runId);
          assert.deepStrictEqual(delayedDone.result, { outcome: "done", commitSha: "abc1234" });
          assert.strictEqual(recordedQuietMs.get(delayedKey), Duration.toMillis("3 minutes"));

          delayedBehavior.set("v3-retry", { delayMs: 60_000, output: { commitSha: "def5678" } });
          const retryRun = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-retry",
              step: "build/implement/1/retry/1",
              timeout: "30 minutes",
            },
            { version: 3, idempotencyKey: "v3-retry" },
          );
          const retryKey = `${retryRun.runId}/build/implement/1/retry/1/0`;
          const retryDone = yield* waitCompleted(workflows, retryRun.runId);
          assert.deepStrictEqual(retryDone.result, { outcome: "done", commitSha: "def5678" });
          assert.strictEqual(recordedQuietMs.get(retryKey), Duration.toMillis("3 minutes"));

          delayedBehavior.set("v3-explicit-short", {
            delayMs: 48_000,
            output: { commitSha: "too-late" },
          });
          const explicitShort = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-explicit-short",
              step: "align/brief/1",
              timeout: "30 minutes",
              quiet: "10 seconds",
            },
            { version: 3, idempotencyKey: "v3-explicit-short" },
          );
          const explicitShortKey = `${explicitShort.runId}/align/brief/1/0`;
          const explicitShortDone = yield* waitCompleted(workflows, explicitShort.runId);
          assert.strictEqual(recordedQuietMs.get(explicitShortKey), 10_000);
          assert.deepStrictEqual(explicitShortDone.result, {
            outcome: "failed",
            reason: "the agent did not return a result: its turn ended with none accepted",
          });

          delayedBehavior.set("v3-explicit-zero", {
            delayMs: 5_000,
            output: { commitSha: "nope" },
          });
          const explicitZero = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-explicit-zero",
              step: "align/brief/1",
              timeout: "30 minutes",
              quiet: "0 seconds",
            },
            { version: 3, idempotencyKey: "v3-explicit-zero" },
          );
          const explicitZeroKey = `${explicitZero.runId}/align/brief/1/0`;
          const explicitZeroDone = yield* waitCompleted(workflows, explicitZero.runId);
          assert.isUndefined(recordedQuietMs.get(explicitZeroKey));
          assert.deepStrictEqual(explicitZeroDone.result, {
            outcome: "failed",
            reason: "the agent did not return a result: its turn ended with none accepted",
          });

          const noReturns = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-no-returns",
              step: "align/brief/1",
              timeout: "30 minutes",
              omitReturns: true,
            },
            { version: 3, idempotencyKey: "v3-no-returns" },
          );
          const noReturnsKey = `${noReturns.runId}/align/brief/1/0`;
          const noReturnsDone = yield* waitCompleted(workflows, noReturns.runId);
          assert.deepStrictEqual(noReturnsDone.result, { outcome: "done" });
          assert.isUndefined(recordedQuietMs.get(noReturnsKey));

          delayedBehavior.set("v3-no-output", {});
          const beforeBounded = yield* Clock.currentTimeMillis;
          const noOutput = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-no-output",
              step: "build/implement/1",
              timeout: "30 minutes",
            },
            { version: 3, idempotencyKey: "v3-no-output" },
          );
          const noOutputDone = yield* waitCompleted(workflows, noOutput.runId);
          const boundedElapsed = (yield* Clock.currentTimeMillis) - beforeBounded;
          assert.deepStrictEqual(noOutputDone.result, {
            outcome: "failed",
            reason: "the agent did not return a result: its turn ended with none accepted",
          });
          assert.isAtLeast(boundedElapsed, Duration.toMillis("3 minutes"));
          assert.isBelow(boundedElapsed, Duration.toMillis("10 minutes"));

          delayedBehavior.set("v3-timeout-cap", { hang: true });
          const beforeCapped = yield* Clock.currentTimeMillis;
          const capped = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "v3-timeout-cap",
              step: "align/brief/1",
              timeout: "20 seconds",
            },
            { version: 3, idempotencyKey: "v3-timeout-cap" },
          );
          const cappedDone = yield* waitCompleted(workflows, capped.runId);
          const cappedElapsed = (yield* Clock.currentTimeMillis) - beforeCapped;
          assert.strictEqual((cappedDone.result as { readonly outcome: string }).outcome, "failed");
          assert.include(
            (cappedDone.result as { readonly reason?: string }).reason ?? "",
            "it was not done after 20s",
          );
          assert.isBelow(cappedElapsed, Duration.toMillis("1 minute"));

          delayedBehavior.set("v3-audit", { delayMs: 48_000, output: { commitSha: auditSha } });
          const auditRun = yield* workflows.start(
            "chief-steward",
            {
              project: repoDir,
              caseId: "v3-audit",
              step: "build/spec-audit/1",
              timeout: "30 minutes",
              waitForSeed: true,
            },
            { version: 3, idempotencyKey: "v3-audit" },
          );
          const auditKey = `${auditRun.runId}/build/spec-audit/1/0`;
          yield* Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`
              INSERT OR REPLACE INTO workflow_steward (run_id, revision, epoch, phase, state_json)
              VALUES (
                ${auditRun.runId},
                1,
                1,
                'running',
                ${JSON.stringify({
                  epoch: 1,
                  phase: "running",
                  mode: "continue",
                  spent: 0,
                  retries: {},
                  stalled: 0,
                  lastConsumedSeq: 0,
                  maxReceivedSeq: 0,
                  degraded: false,
                  writers: ["codex:gpt-6.3-astra"],
                  failed: [],
                  dispatches: {},
                  abandoned: [],
                  workspace: {
                    worktreePath: auditWtDir,
                    branch: "chief-steward/test",
                    projectRoot: repoDir,
                    cleanSha: auditSha,
                  },
                  tested: auditSha,
                })}
              )
            `,
          ).pipe(Effect.provide(database));
          yield* clock.close;
          yield* Deferred.succeed(auditSeeded, undefined);
          yield* Deferred.await(auditStarted);
          yield* clock.open;
          const auditDone = yield* waitCompleted(workflows, auditRun.runId);
          assert.deepStrictEqual(auditDone.result, { outcome: "done", commitSha: auditSha });
          assert.strictEqual(recordedQuietMs.get(auditKey), Duration.toMillis("3 minutes"));

          delayedBehavior.set("v2-unchanged", { delayMs: 5_000, output: { commitSha: "v2" } });
          const v2Run = yield* workflows.start(
            "chief-steward",
            { project: "p1", caseId: "v2-unchanged" },
            { version: 2, idempotencyKey: "v2-unchanged" },
          );
          const v2Key = `${v2Run.runId}/build/implement/1/0`;
          const v2Done = yield* waitCompleted(workflows, v2Run.runId);
          assert.isUndefined(recordedQuietMs.get(v2Key));
          assert.include(String(v2Done.result), "none accepted");

          delayedBehavior.set("general-unchanged", {
            delayMs: 5_000,
            output: { commitSha: "gen" },
          });
          const generalRun = yield* workflows.start(
            "general-receipt",
            { project: "p1", caseId: "general-unchanged" },
            { version: 1, idempotencyKey: "general-unchanged" },
          );
          const generalKey = `${generalRun.runId}/work/0`;
          const generalDone = yield* waitCompleted(workflows, generalRun.runId);
          assert.isUndefined(recordedQuietMs.get(generalKey));
          assert.include(String(generalDone.result), "none accepted");
        }),
        [stewardV3, stewardV2, generalWf],
      );
      const developmentRun = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "resume-development",
              step: "build/implement/1",
              timeout: "45 minutes",
            },
            { version: 3, idempotencyKey: "resume-development" },
          );
          yield* Deferred.await(coding);
          yield* clock.close;
          yield* TestClock.adjust("46 minutes");
          yield* Deferred.await(reviewed);
          yield* clock.open;
          return runId;
        }).pipe(Effect.ensuring(clock.open)),
        [stewardV3],
      );
      restored = true;
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const settled = yield* waitCompleted(workflows, developmentRun);
          assert.deepStrictEqual(settled.result, { outcome: "done", commitSha: "continued" });
          assert.strictEqual(developmentReviews, 1);
          assert.strictEqual((yield* workflows.get(developmentRun)).steward?.spent, 0);
          assert.lengthOf(
            [...starts.values()].filter((call) => call.origin.runId === developmentRun),
            1,
          );
        }),
        [stewardV3],
      );
      const interrupted = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          delayedBehavior.set("forgot-receipt", {});
          const { runId } = yield* workflows.start(
            "chief-steward",
            {
              project: "p1",
              caseId: "forgot-receipt",
              step: "align/brief/1",
              timeout: "30 minutes",
            },
            { version: 3, idempotencyKey: "forgot-receipt" },
          );
          yield* Deferred.await(reminderStarted);
          return runId;
        }),
        [stewardV3],
      );
      rebooted = true;
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const done = yield* waitCompleted(workflows, interrupted);
          assert.deepStrictEqual(done.result, { outcome: "done", commitSha: "recovered" });
          const calls = [...starts.values()].filter((call) => call.origin.runId === interrupted);
          assert.lengthOf(calls, 2);
          assert.lengthOf(reminders, 1);
          assert.strictEqual(calls[1]?.stewardReminderFor, calls[0]?.key);
          assert.strictEqual(calls[1]?.model?.model, coderModel.model);
          assert.strictEqual(recordedQuietMs.get(calls[1]!.key), 120_000);
          assert.strictEqual((yield* workflows.get(interrupted)).steward?.spent, 0);
          for (const [caseId, expected] of [
            ["provider-down", [coderModel, coderModel, auditorModel]],
            ["provider-quota", [coderModel, auditorModel]],
            ["provider-unknown", [coderModel]],
            ["provider-unauthorized", [coderModel]],
            ["provider-near-deadline", [coderModel]],
          ] as const) {
            const { runId } = yield* workflows.start(
              "chief-steward",
              {
                project: "p1",
                caseId,
                step: "align/brief/1",
                timeout: caseId === "provider-near-deadline" ? "20 seconds" : "30 minutes",
                candidates: caseId === "provider-unauthorized" ? [] : [coderModel, auditorModel],
              },
              { version: 3, idempotencyKey: caseId },
            );
            const settled = yield* waitCompleted(workflows, runId);
            const attempts = [...starts.values()].filter((call) => call.origin.runId === runId);
            assert.deepStrictEqual(
              attempts.map((call) => call.model),
              [...expected],
            );
            if (expected.length > 1) {
              assert.deepStrictEqual(settled.result, { outcome: "done", commitSha: "alternate" });
              assert.isUndefined(attempts.at(-1)?.thread);
            } else {
              assert.strictEqual((settled.result as { outcome: string }).outcome, "failed");
            }
            const detail = yield* workflows.get(runId);
            assert.strictEqual(detail.steward?.spent, expected.length - 1);
            assert.strictEqual(
              detail.steps.find((step) => step.name === "align/brief/1")?.attempts,
              expected.length,
            );
          }
        }),
        [stewardV3],
      );
    }).pipe(
      Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer)),
      Effect.scoped,
    ),
);
