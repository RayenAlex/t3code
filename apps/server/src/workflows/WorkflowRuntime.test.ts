import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/133_WorkflowRunResultPreviews.ts";
import { type AgentResult, WorkflowAgents, WorkflowAgentError } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  CHIEF_STEWARD_WORKFLOW_SOURCE,
  buildChiefStewardWorkflowSource,
} from "../../../web/src/custom-dock/prd-discussion/workflow/bundledWorkflow.ts";
import { definitionDriftReason } from "./workflow.ts";
import StewardMigration from "../persistence/Migrations/141_StewardControl.ts";
import WorkflowRunDefinitionDigestMigration from "../persistence/Migrations/154_WorkflowRunDefinitionDigest.ts";
import { chargeRecovery } from "./StewardDispatch.ts";
import { statusOf } from "./StewardStore.ts";

/** Waits to be let go. */
const hold = `T3.workflow("hold", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const greet = (says: string) => `const { workflow } = T3;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(${JSON.stringify(says)}),
);
`;

const makeInMemoryAgents = () => {
  const turns = new Map<string, Deferred.Deferred<AgentResult>>();
  const turn = (key: string) => {
    const existing = turns.get(key);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<AgentResult>();
    turns.set(key, created);
    return created;
  };
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turn(input.key);
        return {
          threadId: input.thread ?? `thread-${input.key}`,
          turnId: input.key,
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        };
      }),
    result: (started) => Deferred.await(turn(started.turnId)),
    interrupt: (thread) =>
      Effect.suspend(() => {
        const key = thread.turnId;
        const pending = key === undefined ? undefined : turns.get(key);
        if (pending === undefined) return Effect.succeed("ended" as const);
        return Deferred.succeed(pending, {
          ending: "stopped",
          detail: "interrupted",
          reply: "",
        }).pipe(Effect.map((stopped) => (stopped ? ("stopped" as const) : ("ended" as const))));
      }),
  });
};

const waitForProblem = (
  workflows: Workflows.Workflows["Service"],
  matches: boolean | ((problem: string | null | undefined) => boolean),
) =>
  Workflows.wholeLists(workflows.watch).pipe(
    Stream.filter((snapshot) =>
      typeof matches === "boolean"
        ? (snapshot.definition?.problem != null) === matches
        : matches(snapshot.definition?.problem),
    ),
    Stream.runHead,
  );

const makeFolder = Effect.fn("makeFolder")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-defs-" });
  const directory = path.join(home, "workflows");
  const at = (name: string) => path.join(directory, name);
  yield* fileSystem.makeDirectory(directory);
  return { fileSystem, path, home, directory, at };
});

/** A folder holding `hold.ts`, and the workflow runtime over it on a fresh database. */
const setup = Effect.fn("setup")(function* (
  options: {
    readonly wrap?: (fileSystem: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly agents?: WorkflowAgents["Service"];
    readonly store?: typeof WorkflowStore.layer;
  } = {},
) {
  const { fileSystem, path, home, directory, at } = yield* makeFolder();
  yield* fileSystem.writeFileString(at("hold.ts"), hold);
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(StewardMigration),
      Effect.andThen(WorkflowRunDefinitionDigestMigration),
    ),
    database,
  );
  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions, options.store).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, options.agents ?? makeInMemoryAgents())),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    directory,
    Effect.succeed(true),
  ).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      options.wrap ? options.wrap(fileSystem) : fileSystem,
    ),
  );
  return { fileSystem, at, directory, made, runtime: Layer.effectContext(made), database };
});

it.effect("steward keeps each rejected launch when a resumed step overwrites its detail", () =>
  Effect.gen(function* () {
    let attempt = 0;
    const { fileSystem, at, runtime, database } = yield* setup({
      agents: {
        stewardContext: () =>
          Effect.fail(new WorkflowAgentError({ reason: `Unavailable context ${++attempt}` })),
        start: () => Effect.die("Unexpected launch"),
        result: () => Effect.die("Unexpected wait"),
        interrupt: () => Effect.die("Unexpected interrupt"),
      },
    });
    yield* fileSystem.writeFileString(
      at("chief.ts"),
      `T3.workflow("chief-steward", { version: 3, payload: Schema.Struct({ project: Schema.String }) }, () =>
        Effect.asVoid(T3.agent.try("build/implement/1", { project: "p", brief: "Implement" })));`,
    );
    const runId = yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const run = yield* workflows.start(
        "chief-steward",
        { project: "p" },
        { idempotencyKey: "a" },
      );
      for (const ordinal of [1, 2, 3]) {
        if (ordinal > 1) yield* workflows.resume(run.runId);
        const paused = yield* workflows.waitFor(run.runId, (row) => row.status === "paused");
        assert.include(paused.detail, `Unavailable context ${ordinal}`);
      }
      return run.runId;
    }).pipe(Effect.provide(runtime), Effect.scoped);
    const state = yield* Effect.flatMap(WorkflowStore.WorkflowStore, (store) =>
      store.steward.read(runId),
    ).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))));
    assert.deepStrictEqual(
      state.launchFailures?.map(({ attempt, reason }) => [attempt, reason]),
      [1, 2, 3].map((ordinal) => [ordinal, `Unavailable context ${ordinal}`]),
    );
    assert.strictEqual(state.spent, 0);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.scoped,
    Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
  ),
);

it.effect("steward updates preserve newer versions and edits made after inspection", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    const name = "chief-steward.ts";
    const versionTwo = hold
      .replace('"hold"', '"chief-steward"')
      .replace("version: 1", "version: 2");
    const versionThree = versionTwo.replace("version: 2", "version: 3");
    const current = versionTwo + versionThree;
    const updated = current.replaceAll("nobody", "updated");
    const expected = bytesToHex(sha256(new TextEncoder().encode(current)));
    yield* Effect.gen(function* () {
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      assert.isTrue((yield* definitions.save(name, current, null)).changed);
      const downgrade = yield* definitions.save(name, versionTwo);
      assert.isFalse(downgrade.changed);
      assert.include(downgrade.problems[0]?.message ?? "", "chief-steward@3");
      assert.isFalse((yield* definitions.save(name, updated, null)).changed);
      assert.equal(yield* fileSystem.readFileString(at(name)), current);
      assert.isTrue((yield* definitions.save(name, updated, expected)).changed);
      assert.isFalse((yield* definitions.save(name, current, expected)).changed);
      assert.equal(yield* fileSystem.readFileString(at(name)), updated);

      const revTwo = `const CHIEF_STEWARD_TEMPLATE_REVISION = 2;\n${updated}`;
      const revOne = `const CHIEF_STEWARD_TEMPLATE_REVISION = 1;\n${updated}`;
      const revThree = `const CHIEF_STEWARD_TEMPLATE_REVISION = 3;\n${updated}`;
      const updatedSha = bytesToHex(sha256(new TextEncoder().encode(updated)));
      assert.isTrue((yield* definitions.save(name, revTwo, updatedSha)).changed);
      const revTwoSha = bytesToHex(sha256(new TextEncoder().encode(revTwo)));

      const legacyDowngrade = yield* definitions.save(name, updated, revTwoSha);
      assert.isFalse(legacyDowngrade.changed);
      assert.include(legacyDowngrade.problems[0]?.message ?? "", "revision 2 -> 0");

      const revDowngrade = yield* definitions.save(name, revOne, revTwoSha);
      assert.isFalse(revDowngrade.changed);
      assert.include(revDowngrade.problems[0]?.message ?? "", "revision 2 -> 1");
      assert.equal(yield* fileSystem.readFileString(at(name)), revTwo);

      assert.isTrue((yield* definitions.save(name, revThree, revTwoSha)).changed);
      assert.equal(yield* fileSystem.readFileString(at(name)), revThree);
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("steward recovery reopens SQLite with a full ledger and revokes unused consent", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime, database } = yield* setup();
    yield* fileSystem.writeFileString(
      at("chief.ts"),
      [1, 2, 3]
        .map((version) =>
          hold.replace('"hold"', '"chief-steward"').replace("version: 1", `version: ${version}`),
        )
        .join("\n"),
    );
    const cases = ["stopping", "signing", "consent", "authorized", "reserved", "legacy"] as const;
    const runs = yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      return yield* Effect.forEach(cases, (idempotencyKey) =>
        Effect.gen(function* () {
          const { runId } = yield* workflows.start(
            "chief-steward",
            {},
            {
              idempotencyKey,
              version: idempotencyKey === "legacy" ? 2 : 3,
            },
          );
          yield* workflows.waitFor(runId, (row) => row.status === "waiting");
          return { runId, phase: idempotencyKey };
        }),
      );
    }).pipe(Effect.provide(runtime), Effect.scoped);
    yield* Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const { runId, phase } of runs) {
        if (phase === "legacy") continue;
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            if (phase === "stopping") {
              const probe = { ...state, retries: {} };
              for (const attempt of [1, 2, 3]) {
                assert.strictEqual(
                  chargeRecovery(probe, `build/implement/1/retry/${attempt}`),
                  attempt <= 2,
                );
              }
              assert.strictEqual(probe.spent, 2);
              assert.strictEqual(probe.phase, "awaiting_human");
              const stalled = { ...state, stalled: 3 };
              assert.isFalse(chargeRecovery(stalled, "build/implement/2/retry/1"));
              assert.strictEqual(stalled.spent, 0);
              assert.strictEqual(stalled.phase, "awaiting_human");
            }
            for (let cycle = 1; cycle <= 5; cycle++) {
              for (const attempt of [1, 2]) {
                assert.isTrue(
                  chargeRecovery(
                    state,
                    `build/runtime-verify/${cycle}/${attempt}/retry/${attempt}`,
                  ),
                );
              }
            }
            assert.strictEqual(state.spent, 10);
            assert.isFalse(chargeRecovery(state, "build/implement/6/retry/1"));
            assert.strictEqual(state.phase, "awaiting_human");
            state.phase = phase === "authorized" || phase === "reserved" ? "running" : phase;
            if (phase === "reserved") {
              state.degraded = true;
              state.dispatches.audit = {
                epoch: state.epoch,
                identity: "claude-opus-5-5",
                model: { instanceId: "claude", model: "claude-opus-5-5" },
                writer: false,
                audit: true,
              };
            }
            if (phase === "consent" || phase === "authorized") state.consentFor = "audit";
            if (phase === "authorized") state.consent = "audit";
          }),
        );
      }
    }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      for (const { runId, phase } of runs) {
        const detail = yield* workflows.get(runId);
        if (phase === "legacy") {
          assert.strictEqual(detail.run.version, 2);
          assert.isUndefined(detail.steward);
          assert.strictEqual(
            (yield* workflows
              .stewardSignal(
                {
                  runId,
                  messageId: "pause",
                  value: null,
                  control: { action: "pause", epoch: 1 },
                },
                "device",
              )
              .pipe(Effect.flip))._tag,
            "WorkflowInputError",
          );
          yield* workflows.signal({ runId, wait: "go" }, "legacy", { id: "release" });
          assert.strictEqual(
            (yield* workflows.waitFor(runId, (row) => row.status === "completed")).result,
            "legacy",
          );
          continue;
        }
        assert.strictEqual(detail.steward?.spent, 10);
        assert.strictEqual(
          detail.steward?.phase,
          phase === "consent" || phase === "authorized" ? "consent" : "awaiting_human",
        );
      }
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.scoped,
    Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
  ),
);

it.effect(
  "every file in the folder defines workflows, and a saved file is verified before it runs",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, runtime } = yield* setup({
        wrap: (fileSystem) => ({
          ...fileSystem,
          watch: () => Stream.fromQueue(changed),
        }),
      });
      const writeOutside = (name: string, contents: string) =>
        fileSystem
          .writeFileString(at(name), contents)
          .pipe(Effect.andThen(Queue.offer(changed, { _tag: "Update", path: at(name) })));

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        // A file that does not parse is not written, and says where it breaks.
        const broken = yield* definitions.save("greet.ts", "T3.workflow(\n  'x',\n];\n");
        assert.isFalse(broken.changed);
        assert.deepStrictEqual(
          broken.problems.map((problem) => [problem.file, problem.line]),
          [["greet.ts", 3]],
        );
        // Nor is one that defines what another file already does, or drops what a run needs.
        const twice = yield* definitions.save("again.ts", hold);
        assert.include(
          twice.problems[0]?.message ?? "",
          "hold@1 is defined twice, in again.ts and hold.ts",
        );
        const dropped = yield* definitions.save("hold.ts", greet("hello"));
        assert.include(
          dropped.problems[0]?.message ?? "",
          "hold@1 is no longer defined, and 1 of its runs",
        );
        // Nor one that exports something shaped like a workflow without what the engine walks.
        const shaped = yield* definitions.save(
          "shaped.ts",
          'export default [{ name: "shaped", version: 1, body: () => Effect.void }];\n',
        );
        assert.include(shaped.problems[0]?.message ?? "", "is not a workflow");
        // Nor one with an option nothing reads, or a time a schedule cannot fire at.
        const misspelt = yield* definitions.save(
          "misspelt.ts",
          'T3.workflow("misspelt", { version: 1, payload: Schema.Struct({}), retries: 2 }, () => Effect.void);\n',
        );
        assert.include(misspelt.problems[0]?.message ?? "", "does not take `retries`");
        const late = yield* definitions.save(
          "late.ts",
          'T3.workflow("late", { version: 1, payload: T3.Tick, triggers: [T3.daily("9am")] }, () => Effect.void);\n',
        );
        assert.include(late.problems[0]?.message ?? "", "24-hour time");
        const weekday = yield* definitions.save(
          "weekday.ts",
          'T3.workflow("weekday", { version: 1, payload: T3.Tick, triggers: [T3.daily("09:00", 1)] }, () => Effect.void);\n',
        );
        assert.include(weekday.problems[0]?.message ?? "", "options must be an object");
        const banana = yield* definitions.save(
          "banana.ts",
          'T3.workflow("banana", { version: 1, payload: T3.Tick, triggers: [T3.every("banana")] }, () => Effect.void);\n',
        );
        assert.include(banana.problems[0]?.message ?? "", 'Write one such as "5 minutes"');
        const twoHooks = yield* definitions.save(
          "hooks.ts",
          'T3.workflow("hooks", { version: 1, payload: T3.WebhookRequest, triggers: [T3.webhook("in"), T3.webhook("in")] }, () => Effect.void);\n',
        );
        assert.include(twoHooks.problems[0]?.message ?? "", 'two hooks named "in"');
        assert.include((yield* definitions.remove("hold.ts")).problems[0]?.message ?? "", "hold@1");
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.name),
          ["hold.ts"],
        );
        // The same change made outside the app is refused as a whole: the file still reads as the
        // version that runs, until it is put back.
        yield* writeOutside("hold.ts", greet("hello"));
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        // Only that file is held back: another file's change still runs, and the held one says why.
        const other =
          'T3.workflow("other", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n';
        // A file the folder's naming leaves out says so, instead of never running without a word.
        yield* fileSystem.writeFileString(at("my flow.ts"), other);
        assert.deepStrictEqual(yield* definitions.save("other.ts", other), {
          changed: true,
          problems: [],
        });
        yield* workflows.start("other", {}, { idempotencyKey: "o" });
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => [file.name, file.problems.length]),
          [
            ["hold.ts", 1],
            ["other.ts", 0],
          ],
        );
        assert.deepStrictEqual(
          (yield* definitions.read).problems.map((problem) => problem.file),
          ["my flow.ts"],
        );
        yield* fileSystem.remove(at("my flow.ts"));
        assert.deepStrictEqual(yield* definitions.remove("other.ts"), {
          changed: true,
          problems: [],
        });
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);
        // A change outside the app that defines a version twice in one file is held back too.
        yield* writeOutside("hold.ts", hold + hold);
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);

        // A new file that passes is there from now on, and what it defines can be started.
        const saved = { changed: true, problems: [] };
        assert.deepStrictEqual(yield* definitions.save("greet.ts", greet("hello")), saved);
        assert.equal(yield* fileSystem.readFileString(at("greet.ts")), greet("hello"));
        const greeted = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
        const done = yield* workflows.waitFor(greeted.runId, (run) => run.status === "completed");
        assert.equal(done.result, "hello");
        // The run that was waiting came through the reload and can still be let go.
        yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");

        // Someone breaks a file outside the app: its last good version keeps running, and the
        // other files go on changing.
        yield* writeOutside("greet.ts", "T3.workflow(");
        yield* waitForProblem(workflows, true);
        const read = yield* definitions.read;
        assert.deepStrictEqual(
          read.files.map((file) => [file.name, file.problems.length]),
          [
            ["greet.ts", 1],
            ["hold.ts", 0],
          ],
        );
        const still = yield* workflows.start("greet", {}, { idempotencyKey: "g2" });
        assert.equal(
          (yield* workflows.waitFor(still.runId, (run) => run.status === "completed")).result,
          "hello",
        );
        // And fixes it, saying something else, this time as the file's one default export.
        yield* writeOutside(
          "greet.ts",
          greet("hi").replace("\nworkflow(", "\nexport default workflow("),
        );
        yield* waitForProblem(workflows, false);
        const fixed = yield* workflows.start("greet", {}, { idempotencyKey: "g3" });
        assert.equal(
          (yield* workflows.waitFor(fixed.runId, (run) => run.status === "completed")).result,
          "hi",
        );
        // A file taken away takes its workflows with it.
        assert.deepStrictEqual(yield* definitions.remove("greet.ts"), saved);
        const gone = yield* workflows
          .start("greet", {}, { idempotencyKey: "g4" })
          .pipe(Effect.flip);
        assert.equal(gone._tag, "WorkflowNotRegisteredError");
        // With no file left, nothing runs, and the runs that ended can still be read.
        assert.deepStrictEqual(yield* definitions.remove("hold.ts"), saved);
        assert.equal((yield* workflows.get(held.runId)).run.status, "completed");
        assert.includeMembers(
          (yield* workflows.list()).map((run) => run.runId),
          [held.runId, greeted.runId],
        );
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Vitest's module runner loads a file its own way; only Node keeps a CommonJS file by its path.
it.live("a file without imports or exports loads again after it changes", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("greet.ts"), greet("hi"));
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace('"hi"', '"hello"'));
        const second = yield* loadDefinitions(file, 2);
        return [first.length, second.length];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "--eval", twice, at("greet.ts")],
        { cwd: import.meta.dirname },
      ),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[1,1]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A helper whose name ends in the file's name is named first in the stack, but is not the file.
it.effect("a load error points at the file's line, not a helper whose name ends the same", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("_greet.ts"),
      'export const fail = () => {\n  throw new Error("no");\n};\n',
    );
    yield* fileSystem.writeFileString(
      at("greet.ts"),
      'import { fail } from "./_greet.ts";\n\nfail();\n',
    );
    const { files } = yield* Effect.flatMap(
      WorkflowRuntime.WorkflowDefinitions,
      (definitions) => definitions.read,
    ).pipe(Effect.provide(runtime), Effect.scoped);
    assert.deepStrictEqual(
      files
        .find((file) => file.name === "greet.ts")
        ?.problems.map((problem) => [problem.file, problem.line]),
      [["greet.ts", 3]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a definition without a payload is reported and keeps the other files' workflows", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("nopayload.ts"),
      'T3.workflow("nopayload", { version: 1 }, () => Effect.succeed("hi"));\n',
    );
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const started = yield* workflows
        .start("hold", {}, { idempotencyKey: "h" })
        .pipe(Effect.mapError(String), Effect.exit);
      assert.isTrue(Exit.isSuccess(started), String(started));
      const { files } = yield* Effect.flatMap(
        WorkflowRuntime.WorkflowDefinitions,
        (definitions) => definitions.read,
      );
      assert.include(
        files
          .find((file) => file.name === "nopayload.ts")
          ?.problems.map((problem) => problem.message)
          .join("\n") ?? "",
        "payload",
      );
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Node keeps an imported module by its address, so a helper the file imports must load again too.
it.live("a file loads again with the current version of the helpers it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("_helpers.ts"), 'export const x = "old";\n');
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { x } from "./_helpers.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(x));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "_helpers.ts");
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(helpers, 'export const x = "new";\\nexport const y = "added";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("{ x }", "{ x, y }").replace("version: 1", "version: 2"));
        const second = yield* loadDefinitions(file, 2).pipe(
          Effect.map((loaded) => loaded.map((definition) => definition.version)),
          Effect.catchCause((cause) => Effect.succeed(String(cause))),
        );
        return [first.map((definition) => definition.version), second];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[[1],[2]]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a change held back by a run goes in once that run ends, with no further edit", () =>
  Effect.gen(function* () {
    // The folder's changes are told by hand, so the test does not hang on a watcher starting.
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }),
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      yield* fileSystem.writeFileString(at("hold.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      yield* waitForProblem(workflows, true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
      // Nothing is told of the folder now: the held change goes in on its own.
      yield* waitForProblem(workflows, false);
      assert.deepStrictEqual(
        (yield* definitions.read).files.map((file) => file.workflows),
        [["greet@1"]],
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A rescan loads a file again only when it or a helper it imports changed, so a load that fails
// on a missing helper must count that helper as imported for its creation to be seen.
it.live("a load that cannot find a helper counts it among the files it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { value } from "./helpers/value.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(value));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = NodeFS.realpathSync(process.argv.at(-1));
      const helpers = NodePath.join(NodePath.dirname(file), "helpers");
      const program = Effect.gen(function* () {
        const missing = new Set();
        const failed = yield* loadDefinitions(file, 1, missing).pipe(Effect.flip);
        NodeFS.mkdirSync(helpers);
        NodeFS.writeFileSync(NodePath.join(helpers, "value.ts"), 'export const value = "ready";\\n');
        const found = new Set();
        const loaded = yield* loadDefinitions(file, 2, found);
        return [
          failed._tag,
          [...missing].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          [...found].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          loaded.length,
        ];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(
      stdout.trim(),
      JSON.stringify([
        "WorkflowDefinitionsLoadError",
        ["helpers/value.ts"],
        ["helpers/value.ts"],
        1,
      ]),
      stderr,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("with no engine up, a change still keeps a version a waiting run needs", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let failing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.suspend(() =>
        failing ? Effect.die(new Error("database temporarily unavailable")) : WorkflowStore.make,
      ),
    );
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: () => Stream.fromQueue(changed) }),
      store,
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      // The replacement and the restore both fail, so no engine is left to ask about runs.
      failing = true;
      yield* fileSystem.writeFileString(at("greet.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("greet.ts") });
      yield* waitForProblem(workflows, (text) => text?.includes("engine did not start") === true);
      yield* fileSystem.writeFileString(at("hold.ts"), greet("bye").replace('"greet"', '"bye"'));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      failing = false;
      yield* waitForProblem(
        workflows,
        (text) => text?.includes("hold@1 is no longer defined") === true,
      );
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      assert.equal(
        (yield* workflows.waitFor(held.runId, (run) => run.status === "completed")).result,
        "go on",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a reload does not wait for an agent that is still at work, and its step ends with the turn",
  () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<AgentResult>();
      const started = yield* Deferred.make<void>();
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            Effect.as(Deferred.succeed(started, undefined), {
              threadId: "thread",
              turnId: input.key,
            }),
          result: () => Deferred.await(ended),
          interrupt: () => Effect.succeed("stopped" as const),
        },
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.agent("work", { brief: "Do it.", project: "p" }), (done) => done.value),
);
`,
      );
      const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const helped = yield* ticking(
          Effect.gen(function* () {
            const run = yield* workflows.start("helper", {}, { idempotencyKey: "a" });
            yield* Deferred.await(started);
            yield* workflows.waitFor(run.runId, (row) => row.status === "waiting");
            return run;
          }),
        );

        // The test clock stands still during the save, so an engine that waited for the agent's
        // step to finish would never stop: the step is not given up on, and the turn does not end.
        // The swap cannot be interrupted, so a stuck save is unblocked by ending the turn.
        const saving = yield* Effect.forkChild(definitions.save("greet.ts", greet("hello")));
        const saved = yield* Fiber.await(saving).pipe(
          Effect.timeoutOption("10 seconds"),
          TestClock.withLive,
        );
        if (Option.isNone(saved)) {
          yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "late" });
          yield* ticking(Fiber.await(saving));
          assert.fail("The reload waited for the agent's turn to end.");
        }
        assert.isTrue(Exit.isSuccess(saved.value) && saved.value.value.changed);
        assert.equal((yield* workflows.get(helped.runId)).run.status, "waiting");

        // The turn ends after the reload, and the new engine carries its result into the run.
        yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "all done" });
        const done = yield* ticking(
          workflows.waitFor(helped.runId, (run) => run.status === "completed"),
        );
        assert.equal(done.result, "all done");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancellation stops linked launches and corrections acknowledged late", () =>
  Effect.gen(function* () {
    for (const late of ["work/0", "work/0/correct/0"]) {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const stops: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepThread: (...args) =>
              real
                .stepThread(...args)
                .pipe(
                  Effect.tap(() =>
                    args[4].endsWith(`/${late}`)
                      ? Deferred.succeed(recorded, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            (input.key.endsWith(`/${late}`)
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.void
            ).pipe(Effect.as({ threadId: "thread", environment: "env-b", turnId: input.key })),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "" }),
          interrupt: (turn) =>
            Effect.sync(() => {
              if (!turn.turnId?.endsWith(`/${late}`)) return "ended" as const;
              stops.push(turn);
              return "stopped" as const;
            }),
        },
        store,
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.asVoid(T3.agent("work", { brief: "Do it.", project: "p", environment: "env-b", returns: Schema.Struct({ head: Schema.String }) })),
);
`,
      );
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("helper", {}, { idempotencyKey: late });
        yield* Deferred.await(started);
        yield* workflows.cancel(runId);
        yield* Deferred.succeed(reply, undefined);
        yield* Deferred.await(recorded);
        yield* workflows.sweep;
        assert.deepStrictEqual(stops, [
          { threadId: "thread", environment: "env-b", turnId: `${runId}/${late}` },
        ]);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "workflows are off until turned on, and a run left waiting when they are turned off goes on once they are on again",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, directory, made } = yield* setup();
      // Its top level counts the times it was loaded.
      yield* fileSystem.writeFileString(
        at("counted.ts"),
        "globalThis.t3GatedLoads = (globalThis.t3GatedLoads ?? 0) + 1;\nexport default [];\n",
      );
      const loads = () => (globalThis as { t3GatedLoads?: number }).t3GatedLoads ?? 0;
      yield* Effect.gen(function* () {
        const { turn, context } = yield* WorkflowRuntime.gate(made, directory);
        const workflows = Context.get(context, Workflows.Workflows);
        const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
        const start = workflows.start("hold", {}, { idempotencyKey: "h" });

        assert.equal((yield* Effect.flip(start)).message, Workflows.OFF);
        assert.equal((yield* Effect.flip(workflows.list())).message, Workflows.OFF);
        assert.deepStrictEqual((yield* definitions.read).files, []);
        assert.equal(loads(), 0);

        yield* turn(true);
        assert.equal(loads(), 1);
        const held = yield* start;
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        yield* turn(false);
        const signal = workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        assert.equal((yield* Effect.flip(signal)).message, Workflows.OFF);

        yield* turn(true);
        yield* signal;
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");
      }).pipe(Effect.scoped, Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "chief-steward@4 runs startup recovery without v3 registered and scales slice recovery budgets independently",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, runtime, database } = yield* setup();
      yield* fileSystem.writeFileString(
        at("chief-v4.ts"),
        hold.replace('"hold"', '"chief-steward"').replace("version: 1", "version: 4"),
      );
      const runId = yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "chief-steward",
          {},
          { idempotencyKey: "v4-restart", version: 4 },
        );
        yield* workflows.waitFor(runId, (row) => row.status === "waiting");
        return runId;
      }).pipe(Effect.provide(runtime), Effect.scoped);

      yield* Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        yield* store.steward.change(runId, (state) =>
          Effect.sync(() => {
            assert.strictEqual(statusOf(state).limit, 10);
            for (const slice of ["s1", "s2", "s3", "s4"] as const) {
              assert.isTrue(chargeRecovery(state, `build/slice/${slice}/implement/1/retry/1`));
              assert.isTrue(chargeRecovery(state, `build/slice/${slice}/implement/1/retry/2`));
              assert.isTrue(
                chargeRecovery(state, `build/slice/${slice}/runtime-verify/1/1/retry/1`),
              );
              assert.isTrue(
                chargeRecovery(state, `build/slice/${slice}/runtime-verify/1/2/retry/1`),
              );
            }
            assert.strictEqual(state.spent, 16);
            assert.strictEqual(state.retries["build/slice/s1/runtime-verify/1"], 2);
            assert.strictEqual(state.retries["build/slice/s2/runtime-verify/1"], 2);
            assert.strictEqual(statusOf(state).limit, 16);
            assert.isFalse(chargeRecovery(state, "build/slice/s1/runtime-verify/1/3/retry/1"));
            assert.strictEqual(state.phase, "awaiting_human");
            state.phase = "signing";
          }),
        );
      }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const detail = yield* workflows.get(runId);
        assert.strictEqual(detail.run.version, 4);
        assert.strictEqual(detail.steward?.spent, 16);
        assert.strictEqual(detail.steward?.limit, 16);
        assert.strictEqual(detail.steward?.phase, "awaiting_human");
        const resumed = yield* workflows.stewardSignal(
          {
            runId,
            messageId: "resume-v4",
            value: null,
            control: { action: "return_continue", epoch: detail.steward!.epoch },
          },
          "device",
        );
        assert.strictEqual(resumed.delivery, "delivered");
        assert.strictEqual(resumed.steward?.phase, "running");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    ),
);

it.effect(
  "R10: WORKFLOW_VERSION_DRIFT blocks mutating an active version on hot reload and cold restart replay while allowing additive v5 upgrades",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, runtime, directory, database } = yield* setup();
      const chiefV4 = `T3.workflow("chief-steward", { version: 4, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "v4")),
);
`;
      const chiefV4Mutated = `T3.workflow("chief-steward", { version: 4, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.andThen(
    T3.step("injected-v4", { returns: Schema.String }, Effect.succeed("mutated")),
    Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "v4-mutated")),
  ),
);
`;
      const chiefV4PlusV5 = `${chiefV4}
T3.workflow("chief-steward", { version: 5, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("v5-ready"),
);
`;
      yield* fileSystem.writeFileString(at("chief.ts"), chiefV4);

      const driftV1Original = `T3.workflow("drift", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.gen(function* () {
    const first = yield* T3.step("first", { returns: Schema.String }, Effect.succeed("ok"));
    const wake = yield* T3.wait("go", { returns: Schema.String });
    return first + ":" + Option.getOrElse(wake, () => "none");
  }),
);
`;
      const driftV1Mutated = `T3.workflow("drift", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.gen(function* () {
    yield* T3.step(
      "injected-earlier",
      { returns: Schema.String },
      Effect.sync(() => {
        (globalThis as { __r10InjectedCalls?: number }).__r10InjectedCalls =
          ((globalThis as { __r10InjectedCalls?: number }).__r10InjectedCalls ?? 0) + 1;
        return "bad";
      }),
    );
    const first = yield* T3.step("first", { returns: Schema.String }, Effect.succeed("ok"));
    const wake = yield* T3.wait("go", { returns: Schema.String });
    return first + ":" + Option.getOrElse(wake, () => "none");
  }),
);
`;
      yield* fileSystem.writeFileString(at("drift.ts"), driftV1Original);
      (globalThis as { __r10InjectedCalls?: number }).__r10InjectedCalls = 0;

      const driftRunId = yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;

        // Part A: Live hot-reload blocks mutating active chief-steward@4, but allows adding chief-steward@5 alongside frozen v4
        const v4Run = yield* workflows.start(
          "chief-steward",
          {},
          { idempotencyKey: "r10-v4-live", version: 4 },
        );
        yield* workflows.waitFor(v4Run.runId, (row) => row.status === "waiting");

        const rejected = yield* definitions.save("chief.ts", chiefV4Mutated);
        assert.isFalse(rejected.changed);
        assert.isTrue(
          rejected.problems.some((problem) => problem.message.includes("WORKFLOW_VERSION_DRIFT")),
        );

        const upgraded = yield* definitions.save("chief.ts", chiefV4PlusV5);
        assert.isTrue(upgraded.changed);
        assert.deepStrictEqual(upgraded.problems, []);

        const v5Run = yield* workflows.start(
          "chief-steward",
          {},
          { idempotencyKey: "r10-v5-new", version: 5 },
        );
        const v5Done = yield* workflows.waitFor(v5Run.runId, (row) => row.status === "completed");
        assert.strictEqual(v5Done.result, "v5-ready");

        // Unblock and finish v4 run cleanly
        yield* workflows.signal({ runId: v4Run.runId, wait: "go" }, "done-v4", { id: "r10-v4" });
        const v4Done = yield* workflows.waitFor(v4Run.runId, (row) => row.status === "completed");
        assert.strictEqual(v4Done.result, "done-v4");

        // Start drift@1 and pause at wait("go") before cold restart
        const driftRun = yield* workflows.start("drift", {}, { idempotencyKey: "r10-drift-1" });
        yield* workflows.waitFor(driftRun.runId, (row) => row.status === "waiting");
        return driftRun.runId;
      }).pipe(Effect.provide(runtime), Effect.scoped);

      // Part B: Mutate drift@1 on disk while server is down, then boot a fresh runtime on same DB
      yield* fileSystem.writeFileString(at("drift.ts"), driftV1Mutated);
      const rebooted = Layer.effectContext(
        WorkflowRuntime.make(
          Effect.succeed((defs) =>
            WorkflowEngine.layer(defs).pipe(
              Layer.provide(Layer.succeed(WorkflowAgents, makeInMemoryAgents())),
              Layer.provide(database),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
          directory,
          Effect.succeed(true),
        ),
      );

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const resumeErr = yield* Effect.flip(workflows.resume(driftRunId));
        assert.include(resumeErr.message, "WORKFLOW_VERSION_DRIFT");

        const paused = yield* workflows.get(driftRunId);
        assert.strictEqual(paused.run.status, "paused");
        assert.include(paused.run.detail ?? "", "WORKFLOW_VERSION_DRIFT");

        // Even signalling & sweeping must NEVER replay the mutated body or run injected-earlier
        yield* workflows
          .signal({ runId: driftRunId, wait: "go" }, "late-wake", { id: "r10-late" })
          .pipe(Effect.ignore);
        yield* workflows.sweep;

        const afterSweep = yield* workflows.get(driftRunId);
        assert.strictEqual(afterSweep.run.status, "paused");
        assert.isFalse(afterSweep.steps.some((step) => step.name === "injected-earlier"));
        assert.strictEqual((globalThis as { __r10InjectedCalls?: number }).__r10InjectedCalls, 0);
      }).pipe(Effect.provide(rebooted), Effect.scoped);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    ),
);

it.live(
  "loads the frozen steward definitions and seals v5 only after late messages are handled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-runtime-" }),
      );
      const project = path.join(root, "repo");
      const worktreePath = path.join(root, "isolated");
      yield* fs.makeDirectory(project);
      const git = (...args: string[]) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
              { cwd: project },
            ),
          )
          .pipe(
            Effect.map((text) => text.trim()),
            Effect.orDie,
          );
      yield* git("init", "-b", "main");
      yield* fs.writeFileString(
        path.join(project, "proof.test.mjs"),
        "import assert from 'node:assert/strict'; assert.ok(true);",
      );
      yield* git("add", "proof.test.mjs");
      const sha = yield* git("commit-tree", yield* git("write-tree"), "-m", "fixture");
      yield* git("update-ref", "HEAD", sha);
      const coder = { instanceId: "codex", model: "coder" };
      const auditor = { instanceId: "claude", model: "auditor" };
      const calls: string[] = [];
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          stewardContext: (_project, thread) =>
            Effect.succeed({
              projectRoot: project,
              fallback: coder,
              ...(thread ? { threadModel: coder } : {}),
              providers: [coder, auditor].map((model) => ({
                instanceId: ProviderInstanceId.make(model.instanceId),
                driver: ProviderDriverKind.make(model === coder ? "codex" : "claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [
                  { slug: model.model, name: model.model, isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              })),
            }),
          start: (input) =>
            Effect.gen(function* () {
              calls.push(input.origin.step);
              const strategy = input.launch?.workspace;
              if (strategy?.type === "worktree")
                yield* git("worktree", "add", "-b", strategy.branch!, worktreePath, sha);
              return {
                threadId: input.key,
                turnId: input.origin.step,
                ...(input.origin.step.startsWith("build/") ? { worktreePath } : {}),
              };
            }),
          result: (turn) =>
            Effect.sync((): AgentResult => {
              const done = (output: NonNullable<AgentResult["output"]>): AgentResult => ({
                ending: "completed",
                detail: "",
                reply: "",
                output,
              });
              if (turn.turnId.startsWith("align/"))
                return done({
                  summary: "prove",
                  goalPoints: ["prove"],
                  assumptions: [],
                  outOfScope: [],
                  invariants: [],
                  rationale: "small",
                  scopeSignals: {
                    estimatedFiles: 1,
                    crossModule: false,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                });
              if (turn.turnId.startsWith("design/"))
                return done({
                  headline: "plan",
                  highlights: [],
                  slices: [
                    {
                      sliceId: "S1",
                      title: "proof",
                      goal: "prove",
                      dependsOn: [],
                      allowedPaths: [],
                      risk: {
                        touchesSecurity: false,
                        touchesPersistence: false,
                        touchesConcurrency: false,
                        touchesPublicApi: false,
                      },
                      requiresInitialAudit: false,
                    },
                  ],
                  obligations: [
                    {
                      obligationId: "test",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "S1",
                      earliestStage: "slice",
                      mustReverifyAtIntegration: true,
                      method: "reproducible_test",
                      commandSpec: { command: "", testFile: "proof.test.mjs", timeoutMs: 10000 },
                      description: "proof",
                    },
                    {
                      obligationId: "audit",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "integration",
                      earliestStage: "integration",
                      mustReverifyAtIntegration: true,
                      method: "independent_audit",
                      description: "audit",
                    },
                  ],
                });
              if (turn.turnId.includes("/spec-audit/"))
                return done({
                  reviewedCommitSha:
                    turn.turnId === "build/integration/spec-audit/1" ? "0".repeat(40) : sha,
                  workingTreeClean: true,
                  verdict: "approved",
                  summary: "checked",
                  findings: [],
                  confirmedObligationIds:
                    turn.turnId === "build/integration/spec-audit/2" ? ["test"] : ["test", "audit"],
                  failedObligationIds: [],
                });
              return done({ commitSha: sha, workingTreeClean: true, summary: "implemented" });
            }),
          interrupt: () => Effect.succeed("ended"),
        },
      });
      const workflowDir = path.resolve(
        import.meta.dirname,
        "../../../web/src/custom-dock/prd-discussion/workflow",
      );
      const template = yield* fs.readFileString(
        path.join(workflowDir, "chief-steward.template.txt"),
      );
      const kernel = yield* fs.readFileString(path.join(workflowDir, "v6/kernel.ts"));
      const file = at("chief.ts");
      const legacy =
        CHIEF_STEWARD_WORKFLOW_SOURCE.split("// --- chief-steward@5")[0]!.replace(
          "TEMPLATE_REVISION = 6",
          "TEMPLATE_REVISION = 4",
        ) + template.slice(template.lastIndexOf("export default"));
      yield* fileSystem.writeFileString(file, legacy);
      const before = yield* WorkflowRuntime.loadDefinitions(file, 101);
      yield* fileSystem.writeFileString(
        file,
        buildChiefStewardWorkflowSource(
          template,
          kernel.replace(
            "return slice.requiresInitialAudit",
            "return true || slice.requiresInitialAudit",
          ),
        ),
      );
      const changed = yield* WorkflowRuntime.loadDefinitions(file, 102);
      yield* fileSystem.writeFileString(file, CHIEF_STEWARD_WORKFLOW_SOURCE);
      const current = yield* WorkflowRuntime.loadDefinitions(file, 103);
      assert.deepStrictEqual(
        current.map((item) => `${item.name}@${item.version}`),
        [1, 2, 3, 4, 5, 6, 7].map((version) => `chief-steward@${version}`),
      );
      for (const definitions of [current, changed])
        assert.deepStrictEqual(
          definitions.slice(0, 4).map((item) => item.digest),
          before.map((item) => item.digest),
        );
      assert.include(
        definitionDriftReason(
          { engine_tag: "chief-steward@6", definition_digest: current[5]!.digest },
          changed[5],
        ) ?? "",
        "WORKFLOW_VERSION_DRIFT",
      );
      yield* Effect.gen(function* () {
        const service = yield* Workflows.Workflows;
        const { runId } = yield* service.start(
          "chief-steward",
          {
            project,
            requirement: "proof",
            skipAlignConfirm: true,
            candidates: [coder, auditor],
            team: { coder, auditor, steward: coder },
          },
          { version: 5, idempotencyKey: "proof" },
        );
        const wait = (name: string) =>
          service.waitFor(
            runId,
            (row) =>
              row.status === "paused" ||
              row.endedAt !== null ||
              row.detail === name ||
              !!row.detail?.startsWith("recover/"),
          );
        for (const cycle of [3, 4]) {
          const name = `signoff/${cycle}`;
          const waiting = yield* wait(name);
          assert.strictEqual(
            waiting.detail,
            name,
            JSON.stringify((yield* service.get(runId)).questions),
          );
          if (cycle === 3)
            yield* service.stewardSignal(
              { runId, messageId: "late", value: { text: "recheck proof" } },
              "device",
            );
          yield* service.answer(runId, name, { choice: "accept_local" });
        }
        const result = yield* wait("completed");
        assert.strictEqual(result.status, "completed", result.detail ?? "");
        assert.deepStrictEqual(
          calls.filter((step) => step.startsWith("build/integration/implement/")),
          ["build/integration/implement/3"],
        );
        assert.strictEqual((yield* service.get(runId)).steward?.phase, "delivered");
        assert.strictEqual((yield* service.get(runId)).steward?.lastConsumedSeq, 1);
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "chief-steward@6 emits initial requestedTier plan and pauses/resumes superseded agent turns without recovery false positives",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-v6-pause-" }),
      );
      const project = path.join(root, "repo");
      const worktreePath = path.join(root, "isolated");
      yield* fs.makeDirectory(project);
      const git = (...args: string[]) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
              { cwd: project },
            ),
          )
          .pipe(
            Effect.map((text) => text.trim()),
            Effect.orDie,
          );
      yield* git("init", "-b", "main");
      yield* fs.writeFileString(
        path.join(project, "proof.test.mjs"),
        "import assert from 'node:assert/strict'; assert.ok(true);",
      );
      yield* git("add", "proof.test.mjs");
      const sha = yield* git("commit-tree", yield* git("write-tree"), "-m", "fixture");
      yield* git("update-ref", "HEAD", sha);

      const coder = { instanceId: "codex", model: "coder" };
      const auditor = { instanceId: "claude", model: "auditor" };
      const alignStarted = yield* Deferred.make<void>();
      const alignInterrupted = yield* Deferred.make<void>();
      const startInputs: Array<{
        readonly step: string;
        readonly key: string;
        readonly thread: string | undefined;
      }> = [];
      let alignCalls = 0;

      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          stewardContext: (_project, thread) =>
            Effect.succeed({
              projectRoot: project,
              fallback: coder,
              ...(thread ? { threadModel: coder } : {}),
              providers: [coder, auditor].map((model) => ({
                instanceId: ProviderInstanceId.make(model.instanceId),
                driver: ProviderDriverKind.make(model === coder ? "codex" : "claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [
                  { slug: model.model, name: model.model, isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              })),
            }),
          start: (input) =>
            Effect.gen(function* () {
              startInputs.push({
                step: input.origin.step,
                key: input.key,
                thread: input.thread,
              });
              const strategy = input.launch?.workspace;
              if (strategy?.type === "worktree")
                yield* git("worktree", "add", "-b", strategy.branch!, worktreePath, sha);
              return {
                threadId: input.thread ?? input.key,
                turnId: input.origin.step,
                ...(input.origin.step.startsWith("build/") ? { worktreePath } : {}),
              };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              const done = (output: NonNullable<AgentResult["output"]>): AgentResult => ({
                ending: "completed",
                detail: "",
                reply: "",
                output,
              });
              if (turn.turnId === "align/brief/1") {
                alignCalls += 1;
                if (alignCalls === 1) {
                  yield* Deferred.succeed(alignStarted, undefined);
                  yield* Deferred.await(alignInterrupted);
                  return {
                    ending: "stopped",
                    detail: "Steward control superseded turn",
                    reply: "",
                  };
                }
              }
              if (turn.turnId.startsWith("align/"))
                return done({
                  summary: "small fix",
                  goalPoints: ["prove pause"],
                  assumptions: [],
                  outOfScope: [],
                  invariants: [],
                  rationale: "small",
                  scopeSignals: {
                    estimatedFiles: 1,
                    crossModule: false,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                });
              if (turn.turnId.startsWith("design/"))
                return done({
                  headline: "plan",
                  highlights: [],
                  slices: [
                    {
                      sliceId: "S1",
                      title: "proof",
                      goal: "prove",
                      dependsOn: [],
                      allowedPaths: [],
                      risk: {
                        touchesSecurity: false,
                        touchesPersistence: false,
                        touchesConcurrency: false,
                        touchesPublicApi: false,
                      },
                      requiresInitialAudit: false,
                    },
                  ],
                  obligations: [
                    {
                      obligationId: "test",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "S1",
                      earliestStage: "slice",
                      mustReverifyAtIntegration: true,
                      method: "reproducible_test",
                      commandSpec: { command: "", testFile: "proof.test.mjs", timeoutMs: 10000 },
                      description: "proof",
                    },
                    {
                      obligationId: "audit",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "integration",
                      earliestStage: "integration",
                      mustReverifyAtIntegration: true,
                      method: "independent_audit",
                      description: "audit",
                    },
                  ],
                });
              if (turn.turnId.includes("/spec-audit/"))
                return done({
                  reviewedCommitSha: sha,
                  workingTreeClean: true,
                  verdict: "approved",
                  summary: "checked",
                  findings: [],
                  confirmedObligationIds: ["test", "audit"],
                  failedObligationIds: [],
                });
              return done({ commitSha: sha, workingTreeClean: true, summary: "implemented" });
            }),
          interrupt: () =>
            Effect.as(Deferred.succeed(alignInterrupted, undefined), "ended" as const),
        },
      });
      yield* fileSystem.writeFileString(at("chief.ts"), CHIEF_STEWARD_WORKFLOW_SOURCE);

      yield* Effect.gen(function* () {
        const service = yield* Workflows.Workflows;
        const { runId } = yield* service.start(
          "chief-steward",
          {
            project,
            requirement: "pause test",
            requestedTier: "small",
            skipAlignConfirm: true,
            candidates: [coder, auditor],
            team: { coder, auditor, steward: coder },
          },
          { version: 6, idempotencyKey: "v6-pause-resume" },
        );

        yield* Deferred.await(alignStarted);
        const beforePause = yield* service.get(runId);
        const initialPlanStep = beforePause.steps.find((s) => s.name === "view/plan/r1/chunk/0");
        assert.isDefined(initialPlanStep);
        const initialPlanChunk = initialPlanStep!.result as { readonly slice?: string } | null;
        assert.deepInclude(JSON.parse(initialPlanChunk?.slice ?? "{}").executionPlan, {
          effectiveTier: "small",
          requestedTier: "small",
        });

        const pausedSignal = yield* service.stewardSignal(
          {
            runId,
            messageId: "pause-v6",
            value: null,
            control: { action: "pause", epoch: beforePause.steward!.epoch },
          },
          "device",
        );
        assert.strictEqual(pausedSignal.delivery, "delivered");

        const pausedRow = yield* service.waitFor(runId, (row) => row.status === "paused");
        assert.strictEqual(pausedRow.status, "paused");
        const pausedDetail = yield* service.get(runId);
        assert.strictEqual(pausedDetail.steward?.phase, "paused");
        assert.strictEqual(pausedDetail.steward?.spent, 0);
        assert.isFalse(pausedDetail.steps.some((s) => s.name.startsWith("recover/")));
        assert.strictEqual(pausedDetail.questions.length, 0);

        const resumedSignal = yield* service.stewardSignal(
          {
            runId,
            messageId: "resume-v6",
            value: null,
            control: { action: "return_continue", epoch: pausedDetail.steward!.epoch },
          },
          "device",
        );
        assert.strictEqual(resumedSignal.delivery, "delivered");
        assert.strictEqual(resumedSignal.steward?.phase, "running");

        const signoffWaiting = yield* service.waitFor(
          runId,
          (row) => row.detail === "signoff/1" || row.endedAt !== null,
        );
        assert.strictEqual(signoffWaiting.detail, "signoff/1");
        yield* service.answer(runId, "signoff/1", { choice: "accept_local" });

        const completed = yield* service.waitFor(runId, (row) => row.endedAt !== null);
        assert.strictEqual(completed.status, "completed", completed.detail ?? "");

        const alignStarts = startInputs.filter((entry) => entry.step.startsWith("align/brief/1"));
        assert.strictEqual(alignStarts.length, 2);
        assert.isUndefined(alignStarts[0]!.thread);
        assert.strictEqual(alignStarts[1]!.step, "align/brief/1/superseded/1");
        assert.strictEqual(alignStarts[1]!.thread, alignStarts[0]!.key);
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "upgrading from the frozen chief-steward@5 bundle to chief-steward@6 keeps a waiting v5 run healthy and allows starting v6",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-v5-upgrade-" }),
      );
      const project = path.join(root, "repo");
      yield* fs.makeDirectory(project);
      const git = (...args: string[]) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
              { cwd: project },
            ),
          )
          .pipe(
            Effect.map((text) => text.trim()),
            Effect.orDie,
          );
      yield* git("init", "-b", "main");
      yield* fs.writeFileString(
        path.join(project, "proof.test.mjs"),
        "import assert from 'node:assert/strict'; assert.ok(true);",
      );
      yield* git("add", "proof.test.mjs");
      const sha = yield* git("commit-tree", yield* git("write-tree"), "-m", "fixture");
      yield* git("update-ref", "HEAD", sha);

      const coder = { instanceId: "codex", model: "coder" };
      const auditor = { instanceId: "claude", model: "auditor" };
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          stewardContext: (_project, thread) =>
            Effect.succeed({
              projectRoot: project,
              fallback: coder,
              ...(thread ? { threadModel: coder } : {}),
              providers: [coder, auditor].map((model) => ({
                instanceId: ProviderInstanceId.make(model.instanceId),
                driver: ProviderDriverKind.make(model === coder ? "codex" : "claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [
                  { slug: model.model, name: model.model, isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              })),
            }),
          start: (input) =>
            Effect.succeed({
              threadId: input.thread ?? input.key,
              turnId: input.origin.step,
            }),
          result: (turn) =>
            Effect.sync((): AgentResult => {
              const done = (output: NonNullable<AgentResult["output"]>): AgentResult => ({
                ending: "completed",
                detail: "",
                reply: "",
                output,
              });
              if (turn.turnId.startsWith("align/"))
                return done({
                  summary: "large fix",
                  goalPoints: ["prove upgrade"],
                  assumptions: [],
                  outOfScope: [],
                  invariants: [],
                  rationale: "large",
                  scopeSignals: {
                    estimatedFiles: 1,
                    crossModule: false,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                });
              if (turn.turnId.startsWith("design/"))
                return done({
                  headline: "plan",
                  highlights: [],
                  slices: [
                    {
                      sliceId: "S1",
                      title: "proof",
                      goal: "prove",
                      dependsOn: [],
                      allowedPaths: [],
                      risk: {
                        touchesSecurity: false,
                        touchesPersistence: false,
                        touchesConcurrency: false,
                        touchesPublicApi: false,
                      },
                      requiresInitialAudit: false,
                    },
                  ],
                  obligations: [
                    {
                      obligationId: "test",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "S1",
                      earliestStage: "slice",
                      mustReverifyAtIntegration: true,
                      method: "reproducible_test",
                      commandSpec: { command: "", testFile: "proof.test.mjs", timeoutMs: 10000 },
                      description: "proof",
                    },
                    {
                      obligationId: "audit",
                      source: "contract",
                      safetyProtected: true,
                      ownerSliceId: "integration",
                      earliestStage: "integration",
                      mustReverifyAtIntegration: true,
                      method: "independent_audit",
                      description: "audit",
                    },
                  ],
                });
              return done({});
            }),
          interrupt: () => Effect.succeed("ended" as const),
        },
      });

      const frozenV5Source = `${CHIEF_STEWARD_WORKFLOW_SOURCE.split(
        "// --- chief-steward@6",
      )[0]!.replace(
        /const CHIEF_STEWARD_TEMPLATE_REVISION = \d+;/,
        "const CHIEF_STEWARD_TEMPLATE_REVISION = 5;",
      )}export default [chiefStewardV1, chiefStewardV2, chiefStewardV3, chiefStewardV4, chiefStewardV5];`;
      assert.notInclude(frozenV5Source, "chief-steward@6");
      yield* fileSystem.writeFileString(at("chief.ts"), frozenV5Source);

      yield* Effect.gen(function* () {
        const service = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const payload = {
          project,
          requirement: "upgrade while waiting",
          requestedTier: "large",
          candidates: [coder, auditor],
          team: { coder, auditor, steward: coder },
        };
        const waitForAsk = (runId: string, name: string) =>
          service.waitFor(
            runId,
            (row) =>
              row.detail === name ||
              row.status === "paused" ||
              row.endedAt !== null ||
              !!row.detail?.startsWith("recover/"),
          );

        const { runId: v5RunId } = yield* service.start("chief-steward", payload, {
          version: 5,
          idempotencyKey: "v5-upgrade",
        });
        const waitingV5 = yield* waitForAsk(v5RunId, "align/confirm/1");
        assert.strictEqual(waitingV5.status, "waiting");
        assert.strictEqual(waitingV5.detail, "align/confirm/1");
        assert.strictEqual(waitingV5.version, 5);

        const upgraded = yield* definitions.save("chief.ts", CHIEF_STEWARD_WORKFLOW_SOURCE);
        assert.isTrue(upgraded.changed);
        assert.deepStrictEqual(upgraded.problems, []);
        assert.strictEqual(
          yield* fileSystem.readFileString(at("chief.ts")),
          CHIEF_STEWARD_WORKFLOW_SOURCE,
        );

        const afterUpgrade = yield* service.get(v5RunId);
        assert.strictEqual(afterUpgrade.run.status, "waiting");
        assert.strictEqual(afterUpgrade.run.version, 5);
        assert.isTrue(
          afterUpgrade.questions.some((question) => question.name === "align/confirm/1"),
        );

        yield* service.answer(v5RunId, "align/confirm/1", { choice: "confirm" });
        const progressedV5 = yield* waitForAsk(v5RunId, "decision/1");
        assert.strictEqual(progressedV5.status, "waiting");
        assert.strictEqual(progressedV5.detail, "decision/1");
        assert.strictEqual(progressedV5.version, 5);

        const { runId: v6RunId } = yield* service.start("chief-steward", payload, {
          version: 6,
          idempotencyKey: "v6-start",
        });
        const waitingV6 = yield* waitForAsk(v6RunId, "align/confirm/1");
        assert.strictEqual(waitingV6.status, "waiting");
        assert.strictEqual(waitingV6.detail, "align/confirm/1");
        assert.strictEqual(waitingV6.version, 6);

        yield* service.answer(v5RunId, "decision/1", { choice: "cancel" });
        yield* service.answer(v6RunId, "align/confirm/1", { choice: "cancel" });
        yield* service.waitFor(v5RunId, (row) => row.endedAt !== null);
        yield* service.waitFor(v6RunId, (row) => row.endedAt !== null);
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R11: user abort preempts a waiting run with highest priority and never dispatches earlier or later agent steps",
  () =>
    Effect.gen(function* () {
      const dispatchedAgents: Array<string> = [];
      const { fileSystem, at, runtime, made } = yield* setup({
        agents: {
          start: (input) =>
            Effect.sync(() => {
              dispatchedAgents.push(input.origin.step);
              return { threadId: "t-unexpected", turnId: input.key };
            }),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "unexpected" }),
          interrupt: () => Effect.succeed("ended" as const),
        },
      });
      yield* fileSystem.writeFileString(
        at("preempt.ts"),
        `T3.workflow("chief-steward", { version: 5, implementationDigest: "before", payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.gen(function* () {
    yield* T3.step("prepare", { returns: Schema.String }, Effect.succeed("prepared"));
    const decision = yield* T3.ask("recover/build/1", {
      title: "Recover build?",
      choices: ["retry_same", "abort"],
    });
    if (Option.isNone(decision) || decision.value.choice === "abort") return "aborted";
    yield* T3.agent("build/implement/1", { brief: "Should never start", project: "p" });
    return "continued";
  }),
);
`,
      );

      const started = yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const started = yield* workflows.start(
          "chief-steward",
          {},
          { idempotencyKey: "r11-abort" },
        );
        yield* workflows.waitFor(started.runId, (row) => row.status === "waiting");
        assert.deepStrictEqual(dispatchedAgents, []);
        return started;
      }).pipe(Effect.provide(runtime), Effect.scoped);

      const original = yield* fileSystem.readFileString(at("preempt.ts"));
      yield* fileSystem.writeFileString(at("preempt.ts"), original.replace('"before"', '"after"'));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const drift = yield* Effect.flip(workflows.resume(started.runId));
        assert.include(drift.message, "WORKFLOW_VERSION_DRIFT");
        yield* workflows.answer(started.runId, "other", { choice: "abort" });
        assert.strictEqual((yield* workflows.get(started.runId)).run.status, "paused");
        yield* workflows.answer(started.runId, "recover/build/1", { choice: "abort" });
        const cancelled = yield* workflows.get(started.runId);
        assert.strictEqual(cancelled.run.status, "cancelled");

        // Late answer, resume, and sweep must all be no-ops / rejected and dispatch zero agents
        yield* workflows
          .answer(started.runId, "recover/build/1", { choice: "retry_same" })
          .pipe(Effect.ignore);
        yield* workflows.resume(started.runId).pipe(Effect.ignore);
        yield* workflows.sweep;

        const final = yield* workflows.get(started.runId);
        assert.strictEqual(final.run.status, "cancelled");
        assert.deepStrictEqual(dispatchedAgents, []);
        assert.isFalse(final.steps.some((step) => step.name === "build/implement/1"));
      }).pipe(Effect.provide(Layer.effectContext(made)), Effect.scoped);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    ),
);

it.live(
  "chief-steward@7 upgrades cleanly over waiting v6, auto-repairs host failures without recovery prompts, drains interjections, and seals on approval",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-v7-e2e-" }),
      );
      const project = path.join(root, "repo");
      const worktreePath = path.join(root, "isolated-v7");
      yield* fs.makeDirectory(project);
      const gitIn = (cwd: string, ...args: string[]) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
              { cwd },
            ),
          )
          .pipe(
            Effect.map((text) => text.trim()),
            Effect.orDie,
          );
      yield* gitIn(project, "init", "-b", "main");
      yield* fs.writeFileString(
        path.join(project, "package.json"),
        JSON.stringify({
          name: "v7-fixture",
          private: true,
          scripts: { test: "node --test app.test.mjs" },
        }),
      );
      yield* fs.writeFileString(
        path.join(project, "app.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("baseline passes", () => { assert.equal(1, 1); });\n`,
      );
      yield* gitIn(project, "add", ".");
      const baseSha = yield* gitIn(
        project,
        "commit-tree",
        yield* gitIn(project, "write-tree"),
        "-m",
        "init",
      );
      yield* gitIn(project, "update-ref", "HEAD", baseSha);

      const coder = { instanceId: "codex", model: "lead-coder" };
      const auditor = { instanceId: "claude", model: "independent-auditor" };
      const leadBriefs: Array<string> = [];
      let leadTurn = 0;
      let latestSha = baseSha;
      let v7RunIdRef = "";
      let lateInterjectSent = false;

      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          stewardContext: (_project, thread) =>
            Effect.succeed({
              projectRoot: project,
              fallback: coder,
              ...(thread ? { threadModel: coder } : {}),
              providers: [coder, auditor].map((model) => ({
                instanceId: ProviderInstanceId.make(model.instanceId),
                driver: ProviderDriverKind.make(model === coder ? "codex" : "claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [
                  { slug: model.model, name: model.model, isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              })),
            }),
          start: (input) =>
            Effect.gen(function* () {
              const strategy = input.launch?.workspace;
              if (strategy?.type === "worktree") {
                yield* gitIn(
                  project,
                  "worktree",
                  "add",
                  "-b",
                  strategy.branch!,
                  worktreePath,
                  baseSha,
                );
              }
              if (input.origin.step.startsWith("build/implement/")) {
                leadBriefs.push(input.prompt);
              }
              return {
                threadId: input.thread ?? input.key,
                turnId: input.origin.step,
                ...(input.origin.step.startsWith("build/") ? { worktreePath } : {}),
              };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              const done = (output: NonNullable<AgentResult["output"]>): AgentResult => ({
                ending: "completed",
                detail: "",
                reply: "",
                output,
              });
              if (turn.turnId.startsWith("align/")) {
                return done({
                  summary: "Deliver autonomous feature",
                  goalPoints: ["Keep app.test.mjs passing and honor user notes"],
                  assumptions: [],
                  outOfScope: [],
                  invariants: [],
                  rationale: "compact",
                  scopeSignals: {
                    estimatedFiles: 1,
                    crossModule: false,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                  goals: [
                    {
                      goalId: "GOAL-01",
                      description: "Deliver target behavior with passing tests",
                      safetyProtected: true,
                      scope: "target_repository",
                    },
                    {
                      goalId: "GOAL-HOST-BOUNDARY",
                      description: "Host verification stays outside target repo",
                      safetyProtected: false,
                      scope: "host",
                    },
                  ],
                });
              }
              if (turn.turnId.startsWith("build/implement/")) {
                leadTurn += 1;
                if (leadTurn === 1) {
                  yield* fs
                    .writeFileString(
                      path.join(worktreePath, "app.test.mjs"),
                      `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("intentional failure first", () => { assert.equal(1, 2); });\n`,
                    )
                    .pipe(Effect.orDie);
                } else {
                  yield* fs
                    .writeFileString(
                      path.join(worktreePath, "app.test.mjs"),
                      `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fixed behavior passes", () => { assert.equal(2, 2); });\n`,
                    )
                    .pipe(Effect.orDie);
                }
                yield* gitIn(worktreePath, "add", ".");
                yield* gitIn(worktreePath, "commit", "-m", `lead turn ${leadTurn}`);
                latestSha = yield* gitIn(worktreePath, "rev-parse", "HEAD");
                return done({
                  status: "ready_for_review",
                  commitSha: latestSha,
                  workingTreeClean: true,
                  summary: `Completed lead turn ${leadTurn}`,
                  remaining: [],
                });
              }
              if (turn.turnId.startsWith("build/spec-audit/")) {
                return done({
                  verdict: "approved",
                  reviewedCommitSha: latestSha,
                  workingTreeClean: true,
                  confirmedGoalIds: ["GOAL-01"],
                  missingGoalIds: [],
                  findings: [],
                  summary: "All goals verified independently",
                });
              }
              return done({});
            }),
          interrupt: () => Effect.succeed("ended" as const),
        },
      });

      const frozenV6Source = `${CHIEF_STEWARD_WORKFLOW_SOURCE.split(
        "// --- chief-steward@7",
      )[0]!.replace(
        /const CHIEF_STEWARD_TEMPLATE_REVISION = \d+;/,
        "const CHIEF_STEWARD_TEMPLATE_REVISION = 6;",
      )}export default [chiefStewardV1, chiefStewardV2, chiefStewardV3, chiefStewardV4, chiefStewardV5, chiefStewardV6];`;
      yield* fileSystem.writeFileString(at("chief.ts"), frozenV6Source);

      yield* Effect.gen(function* () {
        const service = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const { runId: v6RunId } = yield* service.start(
          "chief-steward",
          {
            project,
            requirement: "existing v6 run",
            candidates: [coder, auditor],
            team: { coder, auditor, steward: coder },
          },
          { version: 6, idempotencyKey: "v6-waiting-before-v7" },
        );
        const waitingV6 = yield* service.waitFor(
          v6RunId,
          (row) =>
            row.detail === "align/confirm/1" ||
            row.status === "paused" ||
            row.endedAt !== null ||
            !!row.detail?.startsWith("recover/"),
        );
        assert.strictEqual(waitingV6.status, "waiting");
        assert.strictEqual(waitingV6.detail, "align/confirm/1");

        const upgraded = yield* definitions.save("chief.ts", CHIEF_STEWARD_WORKFLOW_SOURCE);
        assert.isTrue(upgraded.changed);
        assert.deepStrictEqual(upgraded.problems, []);

        const { runId: v7RunId } = yield* service.start(
          "chief-steward",
          {
            project,
            requirement: "Build autonomously without interrupting human",
            skipAlignConfirm: true,
            candidates: [coder, auditor],
            team: { coder, auditor, steward: coder },
          },
          { version: 7, idempotencyKey: "v7-autonomous-e2e" },
        );
        v7RunIdRef = v7RunId;

        const atSignoff = yield* service.waitFor(
          v7RunId,
          (row) => row.detail === "signoff/1" || row.status === "paused" || row.endedAt !== null,
        );
        assert.strictEqual(
          atSignoff.detail,
          "signoff/1",
          JSON.stringify({
            status: atSignoff.status,
            detail: atSignoff.detail,
            steps: (yield* service.get(v7RunId)).steps.map((s) => [s.name, s.status, s.detail]),
          }),
        );
        assert.strictEqual(leadTurn, 2);

        const detailBeforeSignoff = yield* service.get(v7RunId);
        assert.isFalse(
          detailBeforeSignoff.steps.some((step) => step.name.startsWith("recover/")),
          "v7 must not open recovery prompts when host verification fails and auto-repairs",
        );

        if (!lateInterjectSent) {
          lateInterjectSent = true;
          yield* service.stewardSignal(
            {
              runId: v7RunIdRef,
              messageId: "late-note-v7-1",
              value: { text: "Please also confirm empty edge case" },
            },
            "device",
          );
        }
        yield* service.answer(v7RunId, "signoff/1", { choice: "accept_local" });

        const atSignoff2 = yield* service.waitFor(
          v7RunId,
          (row) => row.detail === "signoff/2" || row.status === "paused" || row.endedAt !== null,
        );
        assert.strictEqual(
          atSignoff2.detail,
          "signoff/2",
          JSON.stringify({
            status: atSignoff2.status,
            detail: atSignoff2.detail,
            steps: (yield* service.get(v7RunId)).steps.map((s) => [s.name, s.status, s.detail]),
          }),
        );
        assert.strictEqual(leadTurn, 3);
        assert.include(leadBriefs.at(-1) ?? "", "Please also confirm empty edge case");

        yield* service.answer(v7RunId, "signoff/2", { choice: "accept_local" });
        const finished = yield* service.waitFor(v7RunId, (row) => row.endedAt !== null);
        assert.strictEqual(finished.status, "completed");
        const parsedResult = finished.result as Record<string, unknown> | null;
        assert.strictEqual(parsedResult?.version, 7);
        assert.strictEqual(parsedResult?.deliveryOutcome, "delivered");
        assert.strictEqual(parsedResult?.deliveredSha, latestSha);

        yield* service.answer(v6RunId, "align/confirm/1", { choice: "cancel" });
        yield* service.waitFor(v6RunId, (row) => row.endedAt !== null);
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "chief-steward@7 delivers honest partial outcome without sealing when audit convergence stops",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "steward-v7-partial-" }),
      );
      const project = path.join(root, "repo");
      const worktreePath = path.join(root, "isolated-v7-partial");
      yield* fs.makeDirectory(project);
      const gitIn = (cwd: string, ...args: string[]) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
              { cwd },
            ),
          )
          .pipe(
            Effect.map((text) => text.trim()),
            Effect.orDie,
          );
      yield* gitIn(project, "init", "-b", "main");
      yield* fs.writeFileString(
        path.join(project, "package.json"),
        JSON.stringify({
          name: "v7-partial-fixture",
          private: true,
          scripts: { test: "node --test app.test.mjs" },
        }),
      );
      yield* fs.writeFileString(
        path.join(project, "app.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("passes", () => { assert.equal(1, 1); });\n`,
      );
      yield* gitIn(project, "add", ".");
      const baseSha = yield* gitIn(
        project,
        "commit-tree",
        yield* gitIn(project, "write-tree"),
        "-m",
        "init",
      );
      yield* gitIn(project, "update-ref", "HEAD", baseSha);

      const coder = { instanceId: "codex", model: "lead-coder" };
      const auditor = { instanceId: "claude", model: "independent-auditor" };
      let latestSha = baseSha;
      let leadTurn = 0;

      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          stewardContext: (_project, thread) =>
            Effect.succeed({
              projectRoot: project,
              fallback: coder,
              ...(thread ? { threadModel: coder } : {}),
              providers: [coder, auditor].map((model) => ({
                instanceId: ProviderInstanceId.make(model.instanceId),
                driver: ProviderDriverKind.make(model === coder ? "codex" : "claudeAgent"),
                enabled: true,
                installed: true,
                version: "1",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [
                  { slug: model.model, name: model.model, isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              })),
            }),
          start: (input) =>
            Effect.gen(function* () {
              const strategy = input.launch?.workspace;
              if (strategy?.type === "worktree") {
                yield* gitIn(
                  project,
                  "worktree",
                  "add",
                  "-b",
                  strategy.branch!,
                  worktreePath,
                  baseSha,
                );
              }
              return {
                threadId: input.thread ?? input.key,
                turnId: input.origin.step,
                ...(input.origin.step.startsWith("build/") ? { worktreePath } : {}),
              };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              const done = (output: NonNullable<AgentResult["output"]>): AgentResult => ({
                ending: "completed",
                detail: "",
                reply: "",
                output,
              });
              if (turn.turnId.startsWith("align/")) {
                return done({
                  summary: "Partial convergence test",
                  goalPoints: ["Goal 1"],
                  assumptions: [],
                  outOfScope: [],
                  goals: [
                    {
                      goalId: "GOAL-01",
                      description: "Satisfy security requirement",
                      safetyProtected: true,
                      scope: "target_repository",
                    },
                  ],
                });
              }
              if (turn.turnId.startsWith("build/implement/")) {
                leadTurn += 1;
                if (leadTurn === 1) {
                  yield* fs
                    .writeFileString(path.join(worktreePath, "note.txt"), `attempt ${leadTurn}\n`)
                    .pipe(Effect.orDie);
                  yield* gitIn(worktreePath, "add", ".");
                  yield* gitIn(worktreePath, "commit", "-m", "initial attempt");
                  latestSha = yield* gitIn(worktreePath, "rev-parse", "HEAD");
                }
                return done({
                  status: "ready_for_review",
                  commitSha: latestSha,
                  workingTreeClean: true,
                  summary: `Attempt ${leadTurn}`,
                  remaining: [],
                });
              }
              if (turn.turnId.startsWith("build/spec-audit/")) {
                return done({
                  verdict: "blocked",
                  reviewedCommitSha: latestSha,
                  workingTreeClean: true,
                  confirmedGoalIds: [],
                  missingGoalIds: ["GOAL-01"],
                  findings: [
                    {
                      id: "SEC-REPEAT-1",
                      severity: "blocker",
                      category: "safety_data",
                      goalId: "GOAL-01",
                      summary: "Unresolved security defect",
                      evidence: "Reproduced persistently",
                      safetyProtected: true,
                    },
                  ],
                  summary: "Still blocked by SEC-REPEAT-1",
                });
              }
              return done({});
            }),
          interrupt: () => Effect.succeed("ended" as const),
        },
      });

      yield* fileSystem.writeFileString(at("chief.ts"), CHIEF_STEWARD_WORKFLOW_SOURCE);
      yield* Effect.gen(function* () {
        const service = yield* Workflows.Workflows;
        const { runId } = yield* service.start(
          "chief-steward",
          {
            project,
            requirement: "Test partial outcome",
            skipAlignConfirm: true,
            candidates: [coder, auditor],
            team: { coder, auditor, steward: coder },
          },
          { version: 7, idempotencyKey: "v7-partial-outcome" },
        );
        const atCheckpoint = yield* service.waitFor(
          runId,
          (row) => row.detail === "signoff/1" || row.status === "paused" || row.endedAt !== null,
        );
        assert.strictEqual(
          atCheckpoint.detail,
          "signoff/1",
          JSON.stringify({
            status: atCheckpoint.status,
            detail: atCheckpoint.detail,
            steps: (yield* service.get(runId)).steps.map((s) => [s.name, s.status, s.detail]),
          }),
        );
        yield* service.answer(runId, "signoff/1", { choice: "finish_partial" });
        const finished = yield* service.waitFor(
          runId,
          (row) => row.status === "paused" || row.endedAt !== null,
        );
        assert.strictEqual(
          finished.status,
          "completed",
          JSON.stringify({
            status: finished.status,
            detail: finished.detail,
            steps: (yield* service.get(runId)).steps.map((s) => [s.name, s.status, s.detail]),
          }),
        );
        const parsedResult = finished.result as Record<string, unknown> | null;
        assert.strictEqual(parsedResult?.deliveryOutcome, "partial");
        assert.strictEqual(parsedResult?.partialDelivery, false);
        assert.strictEqual(parsedResult?.deliveredSha, "");
        assert.strictEqual(parsedResult?.candidateSha, latestSha);
        assert.strictEqual(parsedResult?.stopReason, "same_sha_stalled");
        assert.strictEqual(parsedResult?.signoffChoice, "finish_partial");
        const detail = yield* service.get(runId);
        assert.isAtLeast(
          detail.steps.filter((step) => step.name.startsWith("build/spec-audit/")).length,
          2,
          "must complete at least 2 spec-audit cycles before same_sha_stalled",
        );
        assert.isFalse(
          detail.steps.some((step) => step.name.startsWith("report/deliver/")),
          "partial outcome must never call seal",
        );
        assert.isFalse(
          detail.steps.some((step) => step.name.startsWith("recover/")),
          "partial convergence must not interrupt human with recovery prompts",
        );
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
