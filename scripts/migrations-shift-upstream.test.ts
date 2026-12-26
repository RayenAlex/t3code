import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  HELP_TEXT,
  extractUpstreamMigrationMetadata,
  parseGitGrepLines,
  parseIndexedPaths,
  parseLsTreeZ,
  parseMigrationFilename,
  parseShiftArgs,
  planMigrationShifts,
  runMigrationShiftCommand,
  runMigrationShiftProgram,
  type GitTreeFile,
  type MigrationShift,
  type MigrationShiftPlan,
  type MigrationShiftPlanError,
  type MigrationShiftPlanResult,
  type MigrationShiftRunReport,
  type MigrationSidecar,
  type ShiftArgs,
  type ShiftCommandOutcome,
} from "./migrations-shift-upstream.ts";

const DIR = "apps/server/src/persistence/Migrations";
const MIGRATIONS_TS = `${DIR}.ts`;
const BASE_COUNT = 181;
const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const pad = (id: number): string => String(id).padStart(3, "0");
const migrationPath = (id: number, name: string, suffix = ""): string =>
  `${DIR}/${pad(id)}_${name}${suffix}.ts`;
const treeFile = (id: number, name: string, oid = `${pad(id)}-${name}`): GitTreeFile => ({
  path: migrationPath(id, name),
  oid,
});
const sidecarTreeFile = (id: number, name: string, oid: string): GitTreeFile => ({
  path: migrationPath(id, name, ".test"),
  oid,
});
const baseFiles = (): ReadonlyArray<GitTreeFile> =>
  Array.from({ length: BASE_COUNT }, (_, index) => treeFile(index + 1, `Base${pad(index + 1)}`));
const shift = (name: string, oldId: number, newId: number): MigrationShift => ({
  kind: "id-collision",
  name,
  oldId,
  newId,
  oldBasename: `${oldId}_${name}`,
  newBasename: `${newId}_${name}`,
  oldPath: migrationPath(oldId, name),
  newPath: migrationPath(newId, name),
  sidecars: [],
});
const expectedSidecar = (
  kind: MigrationSidecar["kind"],
  oldId: number,
  name: string,
  newId: number,
): MigrationSidecar => ({
  kind,
  oldPath: migrationPath(oldId, name, ".test"),
  newPath: migrationPath(newId, name, ".test"),
});

const expectPlan = (result: MigrationShiftPlanResult): MigrationShiftPlan => {
  if (!result.ok) throw new Error(result.error.message);
  return result.plan;
};
const expectPlanError = (result: MigrationShiftPlanResult): MigrationShiftPlanError => {
  if (result.ok) throw new Error("expected the plan to be rejected");
  return result.error;
};

describe("parseMigrationFilename", () => {
  it("extracts id, name, padding width, and basename from a migration path", () => {
    const path = migrationPath(182, "WorkflowStepMessage");
    assert.deepStrictEqual(parseMigrationFilename(path), {
      id: 182,
      name: "WorkflowStepMessage",
      paddedWidth: 3,
      basename: "182_WorkflowStepMessage.ts",
      path,
    });
    assert.strictEqual(parseMigrationFilename(`${DIR}/099_Padded.ts`)?.paddedWidth, 3);
    assert.strictEqual(parseMigrationFilename(`${DIR}/1234_FourDigits.ts`)?.paddedWidth, 4);
  });

  it("rejects paths that are not a numbered migration directly under Migrations", () => {
    for (const path of [
      migrationPath(182, "UpX", ".test"),
      `${DIR}/182_UpX.tsx`,
      `${DIR}/182_UpX.d.ts`,
      `${DIR}/OrchestrationV2/001_X.ts`,
      `${DIR}/legacyThreadPullRequestKey.ts`,
      `${DIR}/182UpX.ts`,
      `${DIR}/182_Up.X.ts`,
      "apps/server/src/persistence/182_UpX.ts",
    ]) {
      assert.strictEqual(parseMigrationFilename(path), null, path);
    }
  });
});

describe("planMigrationShifts", () => {
  it("renames id collisions to consecutive numbers after the fork's highest migration", () => {
    const plan = expectPlan(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA"), treeFile(183, "LocalB")],
        baseFiles: baseFiles(),
        upstreamFiles: [
          ...baseFiles(),
          treeFile(190, "UpZ"),
          treeFile(183, "UpY"),
          treeFile(182, "UpX"),
        ],
      }),
    );
    assert.strictEqual(plan.localMaxId, 183);
    assert.deepStrictEqual(
      plan.shifts.map((entry) => [entry.kind, entry.oldBasename, entry.newBasename, entry.name]),
      [
        ["id-collision", "182_UpX", "184_UpX", "UpX"],
        ["id-collision", "183_UpY", "185_UpY", "UpY"],
      ],
    );
    assert.deepStrictEqual(
      plan.shifts.map((entry) => [entry.oldId, entry.newId, entry.oldPath, entry.newPath]),
      [
        [182, 184, migrationPath(182, "UpX"), migrationPath(184, "UpX")],
        [183, 185, migrationPath(183, "UpY"), migrationPath(185, "UpY")],
      ],
    );
    assert.deepStrictEqual(plan.unshifted, [
      { name: "UpZ", id: 190, path: migrationPath(190, "UpZ") },
    ]);
    assert.deepStrictEqual(plan.alreadyPresent, []);
    assert.deepStrictEqual(
      plan.operations.map((operation) => [operation.action, operation.oldPath, operation.newPath]),
      [
        ["git-mv", migrationPath(182, "UpX"), migrationPath(184, "UpX")],
        ["git-mv", migrationPath(183, "UpY"), migrationPath(185, "UpY")],
      ],
    );
  });

  it("keeps wider numbers readable when the fork passes 999", () => {
    const plan = expectPlan(
      planMigrationShifts({
        localFiles: [treeFile(999, "Local")],
        baseFiles: [],
        upstreamFiles: [treeFile(182, "UpX"), treeFile(183, "UpY")],
      }),
    );
    assert.deepStrictEqual(
      plan.shifts.map((entry) => entry.newBasename),
      ["1000_UpX", "1001_UpY"],
    );
  });

  it("shifts following upstream migrations too when earlier shifts would collide with their numeric ids", () => {
    const plan = expectPlan(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA"), treeFile(183, "Same", "local-same")],
        baseFiles: baseFiles(),
        upstreamFiles: [
          ...baseFiles(),
          treeFile(182, "Up"),
          treeFile(183, "Same", "upstream-same"),
          treeFile(184, "Next"),
        ],
      }),
    );
    assert.deepStrictEqual(
      plan.shifts.map((entry) => [entry.kind, entry.oldBasename, entry.newBasename]),
      [
        ["id-collision", "182_Up", "184_Up"],
        ["same-path-aa", "183_Same", "185_Same"],
        ["id-collision", "184_Next", "186_Next"],
      ],
    );
    assert.deepStrictEqual(plan.unshifted, []);
  });

  it("fails closed when local or upstream trees already contain duplicate numeric migration ids", () => {
    const localDup = expectPlanError(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA"), treeFile(182, "LocalB")],
        baseFiles: baseFiles(),
        upstreamFiles: [...baseFiles(), treeFile(182, "UpX")],
      }),
    );
    assert.strictEqual(localDup.kind, "id-collision");
    assert.include(localDup.message, "Duplicate local migration id 182");

    const upstreamDup = expectPlanError(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA")],
        baseFiles: baseFiles(),
        upstreamFiles: [...baseFiles(), treeFile(182, "UpA"), treeFile(182, "UpB")],
      }),
    );
    assert.strictEqual(upstreamDup.kind, "id-collision");
    assert.include(upstreamDup.message, "Duplicate upstream migration id 182");
  });

  it("tells a same-path both-added migration apart from a same-number different-name one", () => {
    const plan = expectPlan(
      planMigrationShifts({
        localFiles: [
          ...baseFiles(),
          treeFile(182, "LocalA"),
          treeFile(183, "SameName", "local-same"),
        ],
        baseFiles: baseFiles(),
        upstreamFiles: [
          ...baseFiles(),
          treeFile(182, "UpX"),
          treeFile(183, "SameName", "upstream-same"),
        ],
      }),
    );
    assert.deepStrictEqual(
      plan.shifts.map((entry) => [entry.kind, entry.oldBasename, entry.newBasename]),
      [
        ["id-collision", "182_UpX", "184_UpX"],
        ["same-path-aa", "183_SameName", "185_SameName"],
      ],
    );
    assert.deepStrictEqual(
      plan.operations.map((operation) => [operation.action, operation.oldPath, operation.newPath]),
      [
        ["git-mv", migrationPath(182, "UpX"), migrationPath(184, "UpX")],
        ["write-upstream-blob", migrationPath(183, "SameName"), migrationPath(185, "SameName")],
      ],
    );
  });

  it("skips migrations the fork already integrated under another number (idempotent)", () => {
    const input = {
      localFiles: [
        ...baseFiles(),
        treeFile(182, "RunProviderInstanceIndex", "provider-index"),
        treeFile(183, "Identical", "same-blob"),
        treeFile(184, "Edited", "fork-edited"),
      ],
      baseFiles: baseFiles(),
      upstreamFiles: [
        ...baseFiles(),
        treeFile(175, "RunProviderInstanceIndex", "provider-index"),
        treeFile(183, "Identical", "same-blob"),
        treeFile(176, "Edited", "upstream-original"),
      ],
    };
    const first = expectPlan(planMigrationShifts(input));
    assert.deepStrictEqual(first.shifts, []);
    assert.deepStrictEqual(first.operations, []);
    assert.deepStrictEqual(first.unshifted, []);
    assert.deepStrictEqual(first.alreadyPresent, [
      {
        name: "RunProviderInstanceIndex",
        upstreamPath: migrationPath(175, "RunProviderInstanceIndex"),
        localPath: migrationPath(182, "RunProviderInstanceIndex"),
        identical: true,
      },
      {
        name: "Edited",
        upstreamPath: migrationPath(176, "Edited"),
        localPath: migrationPath(184, "Edited"),
        identical: false,
      },
      {
        name: "Identical",
        upstreamPath: migrationPath(183, "Identical"),
        localPath: migrationPath(183, "Identical"),
        identical: true,
      },
    ]);
    assert.deepStrictEqual(expectPlan(planMigrationShifts(input)), first);
  });

  it("moves sidecar files with their migration and keeps the fork's copy of a both-added sidecar", () => {
    const plan = expectPlan(
      planMigrationShifts({
        localFiles: [
          ...baseFiles(),
          treeFile(182, "LocalA"),
          treeFile(183, "SameName", "local-same"),
          sidecarTreeFile(183, "SameName", "local-test"),
        ],
        baseFiles: baseFiles(),
        upstreamFiles: [
          ...baseFiles(),
          treeFile(182, "UpX"),
          sidecarTreeFile(182, "UpX", "up-x-test"),
          treeFile(190, "UpZ"),
          sidecarTreeFile(190, "UpZ", "up-z-test"),
          treeFile(183, "SameName", "upstream-same"),
          sidecarTreeFile(183, "SameName", "upstream-test"),
        ],
      }),
    );
    assert.deepStrictEqual(
      plan.shifts.map((entry) => [entry.oldBasename, entry.newBasename, entry.sidecars]),
      [
        ["182_UpX", "184_UpX", [expectedSidecar("id-collision", 182, "UpX", 184)]],
        ["183_SameName", "185_SameName", [expectedSidecar("same-path-aa", 183, "SameName", 185)]],
      ],
    );
    assert.deepStrictEqual(
      plan.operations.map((operation) => [operation.action, operation.newPath]),
      [
        ["git-mv", migrationPath(184, "UpX")],
        ["git-mv", migrationPath(184, "UpX", ".test")],
        ["write-upstream-blob", migrationPath(185, "SameName")],
        ["write-upstream-blob", migrationPath(185, "SameName", ".test")],
      ],
    );
    assert.deepStrictEqual(plan.unshifted, [
      { name: "UpZ", id: 190, path: migrationPath(190, "UpZ") },
    ]);
  });

  it("ignores unnumbered helper files but fails closed on unsupported numbered files", () => {
    const helper = expectPlan(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA")],
        baseFiles: baseFiles(),
        upstreamFiles: [
          ...baseFiles(),
          { path: `${DIR}/cleanupHelper.ts`, oid: "helper" },
          { path: `${DIR}/OrchestrationV2/schema.ts`, oid: "schema" },
        ],
      }),
    );
    assert.deepStrictEqual(helper.shifts, []);
    assert.deepStrictEqual(helper.ignoredUpstreamFiles, [
      `${DIR}/cleanupHelper.ts`,
      `${DIR}/OrchestrationV2/schema.ts`,
    ]);

    for (const unsupported of [
      `${DIR}/182-UpX.ts`,
      `${DIR}/001_Base001.extra.test.ts`,
      `${DIR}/182_.ts`,
    ]) {
      const error = expectPlanError(
        planMigrationShifts({
          localFiles: [...baseFiles(), treeFile(182, "LocalA")],
          baseFiles: baseFiles(),
          upstreamFiles: [...baseFiles(), { path: unsupported, oid: "x" }, treeFile(182, "UpX")],
        }),
      );
      assert.strictEqual(error.kind, "invalid-filename");
      assert.include(error.message, unsupported);
    }
  });

  it("fails closed when a shift target already exists", () => {
    const error = expectPlanError(
      planMigrationShifts({
        localFiles: [...baseFiles(), treeFile(182, "LocalA"), treeFile(183, "LocalB")],
        baseFiles: baseFiles(),
        upstreamFiles: [...baseFiles(), treeFile(182, "UpY"), treeFile(184, "UpY")],
      }),
    );
    assert.strictEqual(error.kind, "target-collision");
    assert.include(error.message, migrationPath(184, "UpY"));
  });
});

const upstreamStyleMigrationsTs = [
  "const migrationEntries = [",
  '  [139, "TurnItemFoldPlanningIndexes", () => import("./Migrations/139_TurnItemFoldPlanningIndexes.ts")],',
  '  [182, "WorkflowStepMessage", () => import("./Migrations/182_WorkflowStepMessage.ts")],',
  "  [",
  "    183,",
  '    "LatestAuthoredMessageIndex",',
  '    () => import("./Migrations/183_LatestAuthoredMessageIndex.ts"),',
  "  ],",
  '  [184, "FewerEventIndexWrites", () => import("./Migrations/184_FewerEventIndexWrites.ts")],',
  "] as const;",
  "const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([",
  "  139, 183, 184,",
  "]);",
  "export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 183;",
  "const prefetch = pending.some(([id]) => id === 139 || id === 184)",
  "",
].join("\n");

const forkStyleMigrationsTs = [
  '  [182, "WorkflowStepMessage", () => import("./Migrations/182_WorkflowStepMessage.ts")],',
  '  [183, "LatestAuthoredMessageIndex", () => import("./Migrations/183_LatestAuthoredMessageIndex.ts")],',
  '  [184, "FewerEventIndexWrites", () => import("./Migrations/184_FewerEventIndexWrites.ts")],',
  'const LONG_MIGRATION_NAMES = ["FewerEventIndexWrites", "Unrelated"] as const;',
  "const LONG_MIGRATION_IDS: ReadonlySet<number> = migrationIdsByName(LONG_MIGRATION_NAMES);",
  'export const PREFETCH_MIGRATION_NAMES = ["WorkflowStepMessage"] as const;',
  "export const PREFETCH_MIGRATION_IDS: ReadonlySet<number> =",
  "  migrationIdsByName(PREFETCH_MIGRATION_NAMES);",
  'export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = migrationIdByName("FewerEventIndexWrites");',
  "",
].join("\n");

const upstreamShifts = [
  shift("WorkflowStepMessage", 182, 192),
  shift("LatestAuthoredMessageIndex", 183, 193),
  shift("FewerEventIndexWrites", 184, 194),
];

describe("extractUpstreamMigrationMetadata", () => {
  it("maps upstream numeric id sets and the inline prefetch predicate to shifted migration names", () => {
    const metadata = extractUpstreamMigrationMetadata(upstreamStyleMigrationsTs, upstreamShifts);
    assert.deepStrictEqual(metadata.longMigrationNames, [
      "LatestAuthoredMessageIndex",
      "FewerEventIndexWrites",
    ]);
    assert.deepStrictEqual(metadata.prefetchMigrationNames, ["FewerEventIndexWrites"]);
    assert.strictEqual(metadata.deadlineBreakingName, "LatestAuthoredMessageIndex");
    assert.strictEqual(metadata.upstreamDeadlineBreakingName, "LatestAuthoredMessageIndex");
    assert.deepStrictEqual(metadata.warnings, []);
    assert.deepStrictEqual(metadata.registrationLines, [
      '  [192, "WorkflowStepMessage", () => import("./Migrations/192_WorkflowStepMessage.ts")],',
      '  [193, "LatestAuthoredMessageIndex", () => import("./Migrations/193_LatestAuthoredMessageIndex.ts")],',
      '  [194, "FewerEventIndexWrites", () => import("./Migrations/194_FewerEventIndexWrites.ts")],',
    ]);
  });

  it("reads the name-based form and reports an unshifted deadline migration as context only", () => {
    const metadata = extractUpstreamMigrationMetadata(forkStyleMigrationsTs, upstreamShifts);
    assert.deepStrictEqual(metadata.longMigrationNames, ["FewerEventIndexWrites"]);
    assert.deepStrictEqual(metadata.prefetchMigrationNames, ["WorkflowStepMessage"]);
    assert.strictEqual(metadata.deadlineBreakingName, "FewerEventIndexWrites");
    assert.strictEqual(metadata.upstreamDeadlineBreakingName, "FewerEventIndexWrites");
    assert.deepStrictEqual(metadata.warnings, []);

    const unshifted = extractUpstreamMigrationMetadata(
      forkStyleMigrationsTs,
      upstreamShifts.slice(0, 1),
    );
    assert.deepStrictEqual(unshifted.longMigrationNames, []);
    assert.deepStrictEqual(unshifted.prefetchMigrationNames, ["WorkflowStepMessage"]);
    assert.strictEqual(unshifted.deadlineBreakingName, null);
    assert.strictEqual(unshifted.upstreamDeadlineBreakingName, "FewerEventIndexWrites");
  });

  it("warns instead of guessing when it cannot find or resolve upstream metadata", () => {
    const missing = extractUpstreamMigrationMetadata("export const nothing = 1;", upstreamShifts);
    assert.deepStrictEqual(missing.longMigrationNames, []);
    assert.deepStrictEqual(missing.prefetchMigrationNames, []);
    assert.strictEqual(missing.deadlineBreakingName, null);
    assert.strictEqual(missing.upstreamDeadlineBreakingName, null);
    assert.strictEqual(missing.warnings.length, 3);
    assert.strictEqual(missing.registrationLines.length, upstreamShifts.length);

    const unresolved = extractUpstreamMigrationMetadata(
      [
        "const migrationEntries = [] as const;",
        "const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([182, 999]);",
        "export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 998;",
        "const prefetch = pending.some(([id]) => id === 997)",
      ].join("\n"),
      upstreamShifts,
    );
    assert.deepStrictEqual(unresolved.longMigrationNames, []);
    assert.deepStrictEqual(unresolved.prefetchMigrationNames, []);
    assert.strictEqual(unresolved.deadlineBreakingName, null);
    assert.deepStrictEqual(unresolved.warnings, [
      "LONG_MIGRATION_IDS names ids without a migrationEntries entry: 182, 999",
      "The prefetch id list names ids without a migrationEntries entry: 997",
      "LATEST_DEADLINE_BREAKING_MIGRATION_ID = 998 has no migrationEntries entry",
    ]);
  });
});

describe("git output parsers", () => {
  it("parses ls-tree -z entries and skips subtrees", () => {
    const stdout = [
      "040000 tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\tapps/server/src/persistence/Migrations/OrchestrationV2",
      "100644 blob a1b2c3\tapps/server/src/persistence/Migrations/001_A.ts",
      "100755 blob d4e5f6\tapps/server/src/persistence/Migrations/002_B.ts",
      "",
    ].join("\0");
    assert.deepStrictEqual(parseLsTreeZ(stdout), [
      { path: `${DIR}/001_A.ts`, oid: "a1b2c3" },
      { path: `${DIR}/002_B.ts`, oid: "d4e5f6" },
    ]);
    assert.deepStrictEqual(parseLsTreeZ(""), []);
  });

  it("parses git grep lines and refuses output it cannot read", () => {
    assert.deepStrictEqual(
      parseGitGrepLines(['apps/web/a.test.ts:12:import X from "./182_UpX.ts";', "b.ts:3:"]),
      [
        { file: "apps/web/a.test.ts", line: 12, text: 'import X from "./182_UpX.ts";' },
        { file: "b.ts", line: 3, text: "" },
      ],
    );
    assert.strictEqual(parseGitGrepLines(["no-line-number"]), null);
    assert.deepStrictEqual(parseGitGrepLines([]), []);
  });

  it("reads paths from ls-files output with and without the mode/oid/stage prefix", () => {
    const ours = "1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d5e6f1a2b";
    const theirs = "9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e";
    assert.deepStrictEqual(
      parseIndexedPaths(
        [
          `100644 ${ours} 2\t${DIR}/182_SameName.ts`,
          `100644 ${theirs} 3\t${DIR}/182_SameName.ts`,
          `100644 ${theirs} 3\t${DIR}/182_SameName.test.ts`,
          "",
        ].join("\0"),
      ),
      [`${DIR}/182_SameName.ts`, `${DIR}/182_SameName.ts`, `${DIR}/182_SameName.test.ts`],
    );
    assert.deepStrictEqual(
      parseIndexedPaths([`${DIR}/184_UpX.ts`, `${DIR}/184_UpX.test.ts`, ""].join("\0")),
      [`${DIR}/184_UpX.ts`, `${DIR}/184_UpX.test.ts`],
    );
    assert.deepStrictEqual(parseIndexedPaths(""), []);
  });
});

const expectArgs = (result: ReturnType<typeof parseShiftArgs>): ShiftArgs => {
  if (!result.ok) throw new Error(result.error);
  return result.options;
};

describe("parseShiftArgs", () => {
  it("defaults to a read-only dry-run", () => {
    assert.deepStrictEqual(expectArgs(parseShiftArgs([])), {
      base: undefined,
      head: undefined,
      upstream: undefined,
      write: false,
      json: false,
      help: false,
    });
    assert.deepStrictEqual(
      expectArgs(
        parseShiftArgs(["--head", "fork", "--upstream", "up", "--base", "b", "--write", "--json"]),
      ),
      {
        base: "b",
        head: "fork",
        upstream: "up",
        write: true,
        json: true,
        help: false,
      },
    );
    assert.deepStrictEqual(parseShiftArgs(["-h"]), parseShiftArgs(["--help"]));
    assert.isTrue(expectArgs(parseShiftArgs(["--help"])).help);
  });

  it("rejects unknown options and missing values", () => {
    assert.deepStrictEqual(parseShiftArgs(["--nope"]), {
      ok: false,
      error: "Unknown option: --nope",
    });
    assert.deepStrictEqual(parseShiftArgs(["--base"]), {
      ok: false,
      error: "--base requires a value",
    });
    assert.deepStrictEqual(parseShiftArgs(["--base", "--write"]), {
      ok: false,
      error: "--base requires a value",
    });
    assert.include(HELP_TEXT, "--write");
    assert.include(HELP_TEXT, "Exit codes: 0 ok, 2 invalid input, git error, or unsafe plan.");
  });
});

const runGit = Effect.fn("test.runGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(
        ChildProcess.make("git", [...GIT_FLAGS, ...args], { cwd, stdin: "ignore" }),
      );
      const [stdout, stderr, status] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(proc.stdout)),
          Stream.mkString(Stream.decodeText(proc.stderr)),
          proc.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { status: Number(status), stdout, stderr };
    }),
  );
});

const gitOk = Effect.fn("test.gitOk")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* runGit(cwd, args);
  if (result.status !== 0) {
    return yield* Effect.die(new Error(`git ${args.join(" ")} failed: ${result.stderr}`));
  }
  return result.stdout.trim();
});

interface FixtureFile {
  readonly path: string;
  readonly content: string;
}

interface MigrationSpec {
  readonly id: number;
  readonly name: string;
  readonly content: string;
}

const migration = (id: number, name: string, content: string): MigrationSpec => ({
  id,
  name,
  content,
});
const sidecarTestFile = (id: number, name: string, content: string): FixtureFile => ({
  path: migrationPath(id, name, ".test"),
  content,
});

const writeFiles = Effect.fn("test.writeFiles")(function* (
  root: string,
  files: ReadonlyArray<FixtureFile>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const absPath = path.join(root, file.path);
        yield* fs.makeDirectory(path.dirname(absPath), { recursive: true });
        yield* fs.writeFileString(absPath, file.content);
      }),
    { concurrency: "unbounded" },
  );
});

const readWorktreeFile = Effect.fn("test.readWorktreeFile")(function* (
  root: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(root, relPath));
});

const worktreeHas = Effect.fn("test.worktreeHas")(function* (root: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.exists(path.join(root, relPath));
});

const migrationsTs = (entries: ReadonlyArray<MigrationSpec>, metadata: string): string =>
  [
    "const migrationEntries = [",
    ...entries.map(
      (entry) =>
        `  [${entry.id}, "${entry.name}", () => import("./Migrations/${pad(entry.id)}_${entry.name}.ts")],`,
    ),
    "] as const;",
    metadata,
    "",
  ].join("\n");

const BASE_METADATA = [
  "const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([60]);",
  "export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 60;",
  "const prefetch = pending.some(([id]) => id === 60)",
].join("\n");

const UPSTREAM_METADATA = [
  "const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([60, 183]);",
  "export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 183;",
  "const prefetch = pending.some(([id]) => id === 60 || id === 183)",
].join("\n");

const commitAll = Effect.fn("test.commitAll")(function* (root: string, message: string) {
  yield* gitOk(root, ["add", "-A"]);
  yield* gitOk(root, ["commit", "-q", "-m", message]);
});

const toFixtureFiles = (entries: ReadonlyArray<MigrationSpec>): ReadonlyArray<FixtureFile> =>
  entries.map((entry) => ({ path: migrationPath(entry.id, entry.name), content: entry.content }));

const buildRepo = Effect.fn("test.buildRepo")(function* (spec: {
  readonly localMigrations: ReadonlyArray<MigrationSpec>;
  readonly upstreamMigrations: ReadonlyArray<MigrationSpec>;
  readonly localExtra?: ReadonlyArray<FixtureFile>;
  readonly upstreamExtra?: ReadonlyArray<FixtureFile>;
  readonly upstreamMetadata?: string;
  readonly merge?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* gitOk(root, ["init", "-q", "-b", "main"]);
  yield* gitOk(root, ["config", "user.name", "Migrations Shift Test"]);
  yield* gitOk(root, ["config", "user.email", "migrations-shift@example.com"]);
  const baseMigrations = Array.from({ length: BASE_COUNT }, (_, index) =>
    migration(index + 1, `Base${pad(index + 1)}`, `export default ${index + 1};\n`),
  );
  yield* writeFiles(root, toFixtureFiles(baseMigrations));
  yield* fs.writeFileString(
    path.join(root, MIGRATIONS_TS),
    migrationsTs(baseMigrations, BASE_METADATA),
  );
  yield* commitAll(root, "base");
  const base = yield* gitOk(root, ["rev-parse", "HEAD"]);

  yield* writeFiles(root, [...toFixtureFiles(spec.localMigrations), ...(spec.localExtra ?? [])]);
  yield* fs.writeFileString(
    path.join(root, MIGRATIONS_TS),
    migrationsTs([...baseMigrations, ...spec.localMigrations], BASE_METADATA),
  );
  yield* commitAll(root, "local");
  const head = yield* gitOk(root, ["rev-parse", "HEAD"]);

  yield* gitOk(root, ["checkout", "-q", "-b", "upstream", base]);
  yield* writeFiles(root, [
    ...toFixtureFiles(spec.upstreamMigrations),
    ...(spec.upstreamExtra ?? []),
  ]);
  yield* fs.writeFileString(
    path.join(root, MIGRATIONS_TS),
    migrationsTs(
      [...baseMigrations, ...spec.upstreamMigrations],
      spec.upstreamMetadata ?? BASE_METADATA,
    ),
  );
  yield* commitAll(root, "upstream");
  const upstream = yield* gitOk(root, ["rev-parse", "HEAD"]);
  yield* gitOk(root, ["checkout", "-q", "main"]);

  if (spec.merge === true) {
    const merge = yield* runGit(root, ["merge", "--no-edit", "upstream"]);
    assert.strictEqual(merge.status, 1);
    assert.strictEqual(
      yield* gitOk(root, ["rev-parse", "--verify", "MERGE_HEAD^{commit}"]),
      upstream,
    );
  }
  return { root, base, head, upstream };
});

const snapshotMigrations = Effect.fn("test.snapshotMigrations")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.readDirectory(path.join(root, DIR))).sort();
  const files = yield* Effect.forEach(names, (name) =>
    readWorktreeFile(root, `${DIR}/${name}`).pipe(
      Effect.map((content) => [name, content] as const),
    ),
  );
  return { files, index: yield* gitOk(root, ["ls-files", "-s", "--", DIR]) };
});

type ArgsOverrides = {
  readonly base?: string;
  readonly head?: string;
  readonly upstream?: string;
  readonly write?: boolean;
  readonly json?: boolean;
};

const args = (overrides: ArgsOverrides = {}): ShiftArgs => ({
  base: undefined,
  head: undefined,
  upstream: undefined,
  write: false,
  json: false,
  help: false,
  ...overrides,
});

interface JsonReport extends MigrationShiftRunReport {
  readonly ok: boolean;
}

interface JsonFailure {
  readonly ok: boolean;
  readonly error: string;
}

const jsonOutput = (outcome: ShiftCommandOutcome): JsonReport => {
  assert.strictEqual(outcome.errorLines.length, 0);
  assert.strictEqual(outcome.outputLines.length, 1);
  return decodeJson(outcome.outputLines[0]!) as JsonReport;
};

const jsonFailure = (outcome: ShiftCommandOutcome): JsonFailure => {
  assert.strictEqual(outcome.errorLines.length, 0);
  assert.strictEqual(outcome.outputLines.length, 1);
  return decodeJson(outcome.outputLines[0]!) as JsonFailure;
};

const LOCAL_A_BODY = 'export default "local-a";\n';
const LOCAL_B_BODY = 'export default "local-b";\n';
const UP_X_BODY = 'export default "up-x";\n';
const UP_Y_BODY = 'export default "up-y";\n';
const UP_X_SIDECAR_BODY =
  'import Migration0182 from "./182_UpX.ts";\nexport default Migration0182;\n';
const UP_X_TEST_PATH = "apps/server/src/workflow/UpXStore.test.ts";
const UP_X_TEST_LINE_2 = 'import UpX from "../persistence/Migrations/182_UpX.ts";';
const UP_X_TEST_LINE_4 = 'describe("182_UpX", () => {';
const UP_X_TEST_CONTENT = [
  'import { describe, it } from "vitest";',
  UP_X_TEST_LINE_2,
  "",
  UP_X_TEST_LINE_4,
  '  it("applies", () => UpX());',
  "});",
  "",
].join("\n");

const buildScenarioA = (merge: boolean) =>
  buildRepo({
    localMigrations: [
      migration(182, "LocalA", LOCAL_A_BODY),
      migration(183, "LocalB", LOCAL_B_BODY),
    ],
    upstreamMigrations: [migration(182, "UpX", UP_X_BODY), migration(183, "UpY", UP_Y_BODY)],
    upstreamExtra: [
      sidecarTestFile(182, "UpX", UP_X_SIDECAR_BODY),
      { path: UP_X_TEST_PATH, content: UP_X_TEST_CONTENT },
    ],
    upstreamMetadata: UPSTREAM_METADATA,
    merge,
  });

const SAME_LOCAL_BODY = 'export default "local-same";\n';
const SAME_UPSTREAM_BODY = 'export default "upstream-same";\n';
const SAME_LOCAL_TEST_BODY = 'import Same from "./182_SameName.ts";\nexport default Same;\n';
const SAME_UPSTREAM_TEST_BODY =
  'import Same from "./182_SameName.ts";\nexport const upstream = Same;\n';

const buildScenarioB = (options: { readonly merge: boolean; readonly idCollision: boolean }) =>
  buildRepo({
    localMigrations: [
      migration(182, "SameName", SAME_LOCAL_BODY),
      migration(183, "LocalB", LOCAL_B_BODY),
    ],
    localExtra: [sidecarTestFile(182, "SameName", SAME_LOCAL_TEST_BODY)],
    upstreamMigrations: [
      migration(182, "SameName", SAME_UPSTREAM_BODY),
      ...(options.idCollision ? [migration(183, "UpY", UP_Y_BODY)] : []),
    ],
    upstreamExtra: [sidecarTestFile(182, "SameName", SAME_UPSTREAM_TEST_BODY)],
    upstreamMetadata: UPSTREAM_METADATA,
    merge: options.merge,
  });

it.layer(NodeServices.layer)("migrations-shift-upstream against a real git repository", (it) => {
  it.effect(
    "scenario A: dry-run reports the plan and references without touching anything, then --write renames only the upstream files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* buildScenarioA(true);
        const before = yield* snapshotMigrations(repo.root);

        const dry = yield* runMigrationShiftCommand(repo.root, args());
        assert.strictEqual(dry.exitCode, 0);
        assert.deepStrictEqual(dry.errorLines, []);
        const text = dry.outputLines.join("\n");
        assert.include(text, "DRY-RUN (pass --write to apply)");
        assert.include(text, "localMaxId=183 shifts=2 alreadyPresent=0 unshifted=0");
        assert.include(text, "shift [id-collision] 182_UpX.ts -> 184_UpX.ts");
        assert.include(text, "  sidecar [id-collision] 182_UpX.test.ts -> 184_UpX.test.ts");
        assert.include(text, "shift [id-collision] 183_UpY.ts -> 185_UpY.ts");
        assert.include(
          text,
          `    ${DIR}/182_UpX.test.ts:1: import Migration0182 from "./182_UpX.ts";`,
        );
        assert.include(text, `    ${UP_X_TEST_PATH}:2: ${UP_X_TEST_LINE_2}`);
        assert.include(text, `    ${UP_X_TEST_PATH}:4: ${UP_X_TEST_LINE_4}`);
        assert.include(text, "  183_UpY -> 185_UpY\n    (none)");
        assert.include(text, 'LONG_MIGRATION_NAMES += ["UpY"]');
        assert.include(text, 'PREFETCH_MIGRATION_NAMES += ["UpY"]');
        assert.include(text, 'set it to migrationIdByName("UpY")');
        assert.include(text, '  [184, "UpX", () => import("./Migrations/184_UpX.ts")],');
        assert.include(text, '  [185, "UpY", () => import("./Migrations/185_UpY.ts")],');
        assert.include(text, `(${MIGRATIONS_TS} excluded)`);
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);

        const report = jsonOutput(yield* runMigrationShiftCommand(repo.root, args({ json: true })));
        assert.strictEqual(report.ok, true);
        assert.strictEqual(report.write, false);
        assert.strictEqual(report.mergeInProgress, true);
        assert.strictEqual(report.upstream, "MERGE_HEAD");
        assert.strictEqual(report.upstreamSha, repo.upstream);
        assert.strictEqual(report.headSha, repo.head);
        assert.strictEqual(report.baseSha, repo.base);
        assert.strictEqual(report.plan.localMaxId, 183);
        assert.deepStrictEqual(
          report.plan.shifts.map((entry) => [entry.kind, entry.oldBasename, entry.newBasename]),
          [
            ["id-collision", "182_UpX", "184_UpX"],
            ["id-collision", "183_UpY", "185_UpY"],
          ],
        );
        assert.deepStrictEqual(report.references, [
          {
            oldBasename: "182_UpX",
            newBasename: "184_UpX",
            matches: [
              {
                file: migrationPath(182, "UpX", ".test"),
                line: 1,
                text: 'import Migration0182 from "./182_UpX.ts";',
              },
              { file: UP_X_TEST_PATH, line: 2, text: UP_X_TEST_LINE_2 },
              { file: UP_X_TEST_PATH, line: 4, text: UP_X_TEST_LINE_4 },
            ],
          },
          { oldBasename: "183_UpY", newBasename: "185_UpY", matches: [] },
        ]);
        assert.isTrue(
          report.references
            .flatMap((reference) => reference.matches)
            .every((match) => match.file !== MIGRATIONS_TS),
        );
        assert.deepStrictEqual(report.metadata, {
          longMigrationNames: ["UpY"],
          prefetchMigrationNames: ["UpY"],
          deadlineBreakingName: "UpY",
          upstreamDeadlineBreakingName: "UpY",
          registrationLines: [
            '  [184, "UpX", () => import("./Migrations/184_UpX.ts")],',
            '  [185, "UpY", () => import("./Migrations/185_UpY.ts")],',
          ],
          warnings: [],
        });
        assert.deepStrictEqual(report.applied, []);
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);

        const written = yield* runMigrationShiftProgram(repo.root, {
          base: undefined,
          head: undefined,
          upstream: undefined,
          write: true,
        });
        assert.deepStrictEqual(
          written.applied.map((operation) => [operation.action, operation.newPath]),
          [
            ["git-mv", migrationPath(184, "UpX")],
            ["git-mv", migrationPath(184, "UpX", ".test")],
            ["git-mv", migrationPath(185, "UpY")],
          ],
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(184, "UpX")),
          UP_X_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(184, "UpX", ".test")),
          UP_X_SIDECAR_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(185, "UpY")),
          UP_Y_BODY,
        );
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(182, "UpX")));
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(182, "UpX", ".test")));
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(183, "UpY")));
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(182, "LocalA")),
          LOCAL_A_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(183, "LocalB")),
          LOCAL_B_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(181, "Base181")),
          "export default 181;\n",
        );
        const index = yield* gitOk(repo.root, ["ls-files", "-s", "--", DIR]);
        assert.include(index, migrationPath(184, "UpX"));
        assert.include(index, migrationPath(184, "UpX", ".test"));
        assert.include(index, migrationPath(185, "UpY"));
        assert.notInclude(index, migrationPath(182, "UpX"));
        assert.strictEqual(yield* gitOk(repo.root, ["rev-parse", "HEAD"]), repo.head);
        assert.include(
          yield* fs.readFileString(path.join(repo.root, MIGRATIONS_TS)),
          "<<<<<<< HEAD",
        );

        const rerun = yield* runMigrationShiftCommand(repo.root, args({ write: true }));
        assert.strictEqual(rerun.exitCode, 2);
        assert.include(rerun.errorLines[0]!, `Shift target already exists in the worktree`);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "scenario B: a same-path both-added migration keeps the fork's file and writes the upstream blob under the next number",
    () =>
      Effect.gen(function* () {
        const repo = yield* buildScenarioB({ merge: true, idCollision: true });
        assert.include(
          yield* readWorktreeFile(repo.root, migrationPath(182, "SameName")),
          "<<<<<<< HEAD",
        );
        assert.include(yield* gitOk(repo.root, ["ls-files", "-s", "--", DIR]), " 3\t");

        const dry = jsonOutput(yield* runMigrationShiftCommand(repo.root, args({ json: true })));
        assert.deepStrictEqual(
          dry.plan.operations.map((operation) => [operation.action, operation.newPath]),
          [
            ["write-upstream-blob", migrationPath(184, "SameName")],
            ["write-upstream-blob", migrationPath(184, "SameName", ".test")],
            ["git-mv", migrationPath(185, "UpY")],
          ],
        );
        assert.deepStrictEqual(dry.references, [
          {
            oldBasename: "182_SameName",
            newBasename: "184_SameName",
            matches: [
              {
                file: migrationPath(182, "SameName", ".test"),
                line: 1,
                text: 'import Same from "./182_SameName.ts";',
              },
            ],
          },
          { oldBasename: "183_UpY", newBasename: "185_UpY", matches: [] },
        ]);

        const written = yield* runMigrationShiftProgram(repo.root, {
          base: undefined,
          head: undefined,
          upstream: undefined,
          write: true,
        });
        assert.strictEqual(written.applied.length, 3);
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(182, "SameName")),
          SAME_LOCAL_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(182, "SameName", ".test")),
          SAME_LOCAL_TEST_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(184, "SameName")),
          SAME_UPSTREAM_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(184, "SameName", ".test")),
          SAME_UPSTREAM_TEST_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(185, "UpY")),
          UP_Y_BODY,
        );
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(183, "UpY")));
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(183, "LocalB")),
          LOCAL_B_BODY,
        );
        const index = yield* gitOk(repo.root, ["ls-files", "-s", "--", DIR]);
        assert.notMatch(index, / [123]\t/u);
        assert.strictEqual(
          yield* gitOk(repo.root, ["rev-parse", `:${migrationPath(182, "SameName")}`]),
          yield* gitOk(repo.root, ["rev-parse", `HEAD:${migrationPath(182, "SameName")}`]),
        );
        assert.strictEqual(
          yield* gitOk(repo.root, ["rev-parse", `:${migrationPath(184, "SameName")}`]),
          yield* gitOk(repo.root, ["rev-parse", `upstream:${migrationPath(182, "SameName")}`]),
        );
        assert.strictEqual(yield* gitOk(repo.root, ["rev-parse", "HEAD"]), repo.head);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "scenario B without a merge in progress: dry-run previews with explicit --upstream, while --write refuses without MERGE_HEAD",
    () =>
      Effect.gen(function* () {
        const repo = yield* buildScenarioB({ merge: false, idCollision: false });
        const before = yield* snapshotMigrations(repo.root);
        const outcome = yield* runMigrationShiftCommand(repo.root, args({ upstream: "upstream" }));
        assert.strictEqual(outcome.exitCode, 0);
        assert.strictEqual(outcome.errorLines.length, 0);
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);

        const refused = yield* runMigrationShiftCommand(
          repo.root,
          args({ upstream: "upstream", write: true }),
        );
        assert.strictEqual(refused.exitCode, 2);
        assert.include(refused.errorLines[0]!, "--write requires an active merge");
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(184, "SameName")));
      }).pipe(Effect.scoped),
  );

  it.effect("refuses --write when active merge refs do not match --head or --upstream", () =>
    Effect.gen(function* () {
      const repo = yield* buildScenarioB({ merge: true, idCollision: false });
      const before = yield* snapshotMigrations(repo.root);

      const wrongUpstream = yield* runMigrationShiftCommand(
        repo.root,
        args({ upstream: repo.base, write: true }),
      );
      assert.strictEqual(wrongUpstream.exitCode, 2);
      assert.include(wrongUpstream.errorLines[0]!, "--write requires --upstream to match");
      assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);

      const wrongHead = yield* runMigrationShiftCommand(
        repo.root,
        args({ head: repo.base, write: true }),
      );
      assert.strictEqual(wrongHead.exitCode, 2);
      assert.include(wrongHead.errorLines[0]!, "--write requires --head to match");
      assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "shifts sequential colliding and post-localMax migrations in a real merge with unique numeric ids",
    () =>
      Effect.gen(function* () {
        const repo = yield* buildRepo({
          localMigrations: [
            migration(182, "LocalA", LOCAL_A_BODY),
            migration(183, "Same", SAME_LOCAL_BODY),
          ],
          upstreamMigrations: [
            migration(182, "Up", UP_X_BODY),
            migration(183, "Same", SAME_UPSTREAM_BODY),
            migration(184, "Next", UP_Y_BODY),
          ],
          merge: true,
        });
        const written = yield* runMigrationShiftProgram(repo.root, {
          base: undefined,
          head: undefined,
          upstream: undefined,
          write: true,
        });
        assert.deepStrictEqual(
          written.applied.map((operation) => [operation.action, operation.newPath]),
          [
            ["git-mv", migrationPath(184, "Up")],
            ["write-upstream-blob", migrationPath(185, "Same")],
            ["git-mv", migrationPath(186, "Next")],
          ],
        );
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(184, "Next")));
        assert.strictEqual(yield* readWorktreeFile(repo.root, migrationPath(184, "Up")), UP_X_BODY);
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(185, "Same")),
          SAME_UPSTREAM_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(186, "Next")),
          UP_Y_BODY,
        );
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(183, "Same")),
          SAME_LOCAL_BODY,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to overwrite manual worktree edits in an AA conflict or a target that exists only in the git index",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* buildScenarioB({ merge: true, idCollision: false });
        const manual = 'export default "manual resolution";\n';
        yield* writeFiles(repo.root, [{ path: migrationPath(182, "SameName"), content: manual }]);
        const beforeManual = yield* snapshotMigrations(repo.root);

        const refusedManual = yield* runMigrationShiftCommand(repo.root, args({ write: true }));
        assert.strictEqual(refusedManual.exitCode, 2);
        assert.include(refusedManual.errorLines[0]!, "has manual edits in the worktree");
        assert.strictEqual(
          yield* readWorktreeFile(repo.root, migrationPath(182, "SameName")),
          manual,
        );
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), beforeManual);

        const repoIndexTarget = yield* buildScenarioB({ merge: true, idCollision: false });
        const stagedOnly = 'export default "staged-only";\n';
        const targetRel = migrationPath(184, "SameName");
        yield* writeFiles(repoIndexTarget.root, [{ path: targetRel, content: stagedOnly }]);
        yield* gitOk(repoIndexTarget.root, ["add", "--", targetRel]);
        yield* fs.remove(path.join(repoIndexTarget.root, targetRel));
        assert.isFalse(yield* worktreeHas(repoIndexTarget.root, targetRel));
        const stagedOidBefore = yield* gitOk(repoIndexTarget.root, ["rev-parse", `:${targetRel}`]);

        const refusedIndex = yield* runMigrationShiftCommand(
          repoIndexTarget.root,
          args({ write: true }),
        );
        assert.strictEqual(refusedIndex.exitCode, 2);
        assert.include(refusedIndex.errorLines[0]!, "Shift target already exists in the index");
        assert.isFalse(yield* worktreeHas(repoIndexTarget.root, targetRel));
        assert.strictEqual(
          yield* gitOk(repoIndexTarget.root, ["rev-parse", `:${targetRel}`]),
          stagedOidBefore,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "scenario C: an existing shift target or an invalid ref exits with 2 and writes nothing",
    () =>
      Effect.gen(function* () {
        const repo = yield* buildScenarioA(true);
        yield* writeFiles(repo.root, [{ path: migrationPath(184, "UpX"), content: "taken\n" }]);
        const before = yield* snapshotMigrations(repo.root);
        assert.isTrue(yield* worktreeHas(repo.root, migrationPath(182, "UpX")));

        const dry = yield* runMigrationShiftCommand(repo.root, args());
        assert.strictEqual(dry.exitCode, 2);
        assert.strictEqual(dry.outputLines.length, 0);
        assert.strictEqual(dry.errorLines.length, 1);
        assert.include(
          dry.errorLines[0]!,
          `Shift target already exists in the worktree (already applied?): ${migrationPath(184, "UpX")}`,
        );

        const written = yield* runMigrationShiftCommand(
          repo.root,
          args({ write: true, json: true }),
        );
        assert.strictEqual(written.exitCode, 2);
        assert.deepStrictEqual(jsonFailure(written), {
          ok: false,
          error: dry.errorLines[0]!.replace("migrations-shift-upstream: ", ""),
        });
        assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);
        assert.isFalse(yield* worktreeHas(repo.root, migrationPath(185, "UpY")));

        const missing = "refs/heads/migrations-shift-missing";
        for (const overrides of [
          { head: missing },
          { upstream: missing },
          { base: missing },
        ] as const) {
          const outcome = yield* runMigrationShiftCommand(
            repo.root,
            args({ ...overrides, write: true }),
          );
          assert.strictEqual(outcome.exitCode, 2);
          assert.include(outcome.errorLines[0]!, `Invalid git ref: ${missing}`);
          assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("scenario C without a merge: --write refuses when no merge is in progress", () =>
    Effect.gen(function* () {
      const repo = yield* buildScenarioA(false);
      const before = yield* snapshotMigrations(repo.root);

      const preview = jsonOutput(
        yield* runMigrationShiftCommand(repo.root, args({ upstream: "upstream", json: true })),
      );
      assert.strictEqual(preview.ok, true);
      assert.strictEqual(preview.mergeInProgress, false);
      assert.strictEqual(preview.upstream, "upstream");
      assert.deepStrictEqual(
        preview.plan.shifts.map((entry) => entry.newBasename),
        ["184_UpX", "185_UpY"],
      );
      assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);

      const noMergeDefault = yield* runMigrationShiftCommand(repo.root, args({ write: true }));
      assert.strictEqual(noMergeDefault.exitCode, 2);
      assert.include(noMergeDefault.errorLines[0]!, "--write requires an active merge");

      const written = yield* runMigrationShiftCommand(
        repo.root,
        args({ upstream: "upstream", write: true }),
      );
      assert.strictEqual(written.exitCode, 2);
      assert.include(written.errorLines[0]!, "--write requires an active merge");
      assert.deepStrictEqual(yield* snapshotMigrations(repo.root), before);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to overwrite staged manual resolutions of an AA file even after git add", () =>
    Effect.gen(function* () {
      const repo = yield* buildScenarioB({ merge: true, idCollision: false });
      const resolved = 'export default "manual-staged";\n';
      const samePath = migrationPath(182, "SameName");
      yield* writeFiles(repo.root, [{ path: samePath, content: resolved }]);
      yield* gitOk(repo.root, ["add", "--", samePath]);

      const refused = yield* runMigrationShiftCommand(repo.root, args({ write: true }));
      assert.strictEqual(refused.exitCode, 2);
      assert.include(
        refused.errorLines[0]!,
        "has staged changes in the index that differ from HEAD",
      );
      assert.strictEqual(yield* readWorktreeFile(repo.root, samePath), resolved);
      assert.isFalse(yield* worktreeHas(repo.root, migrationPath(184, "SameName")));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses --write when the post-shift index would keep duplicate numeric ids from alreadyPresent or extra staged files",
    () =>
      Effect.gen(function* () {
        const reusedBody = 'export default "reused";\n';
        const repoAlreadyPresent = yield* buildRepo({
          localMigrations: [
            migration(182, "Local", LOCAL_A_BODY),
            migration(183, "Reused", reusedBody),
          ],
          upstreamMigrations: [
            migration(182, "Reused", reusedBody),
            migration(184, "New", UP_Y_BODY),
          ],
          merge: true,
        });
        const refusedReused = yield* runMigrationShiftCommand(
          repoAlreadyPresent.root,
          args({ write: true }),
        );
        assert.strictEqual(refusedReused.exitCode, 2);
        assert.include(
          refusedReused.errorLines[0]!,
          "Post-shift index would contain duplicate migration id 182",
        );

        const repoExtraStaged = yield* buildRepo({
          localMigrations: [
            migration(182, "Local", LOCAL_A_BODY),
            migration(183, "Same", SAME_LOCAL_BODY),
          ],
          upstreamMigrations: [migration(183, "Same", SAME_UPSTREAM_BODY)],
          merge: true,
        });
        const manualPath = migrationPath(184, "Manual");
        yield* writeFiles(repoExtraStaged.root, [
          { path: manualPath, content: "export default 184;\n" },
        ]);
        yield* gitOk(repoExtraStaged.root, ["add", "--", manualPath]);

        const refusedExtra = yield* runMigrationShiftCommand(
          repoExtraStaged.root,
          args({ write: true }),
        );
        assert.strictEqual(refusedExtra.exitCode, 2);
        assert.include(
          refusedExtra.errorLines[0]!,
          "Post-shift index would contain duplicate migration id 184",
        );
        assert.isFalse(yield* worktreeHas(repoExtraStaged.root, migrationPath(184, "Same")));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to overwrite AA worktree edits inside conflict-like template strings or a prepended UTF-8 BOM",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const localBody = [
          'const side = "local";',
          "const snippet = `",
          ">>>>>>> content",
          "`;",
          "export default [side, snippet];",
          "",
        ].join("\n");
        const upstreamBody = [
          'const side = "upstream";',
          "const snippet = `",
          ">>>>>>> content",
          "`;",
          "export default [side, snippet];",
          "",
        ].join("\n");
        const repoTemplate = yield* buildRepo({
          localMigrations: [migration(182, "Same", localBody)],
          upstreamMigrations: [migration(182, "Same", upstreamBody)],
          merge: true,
        });
        const samePath = migrationPath(182, "Same");
        const originalText = yield* readWorktreeFile(repoTemplate.root, samePath);
        assert.include(originalText, ">>>>>>> content");
        const editedText = originalText.replace(">>>>>>> content", ">>>>>>> manual");
        yield* writeFiles(repoTemplate.root, [{ path: samePath, content: editedText }]);

        const refusedTemplate = yield* runMigrationShiftCommand(
          repoTemplate.root,
          args({ write: true }),
        );
        assert.strictEqual(refusedTemplate.exitCode, 2);
        assert.include(refusedTemplate.errorLines[0]!, "has manual edits in the worktree");
        assert.strictEqual(yield* readWorktreeFile(repoTemplate.root, samePath), editedText);
        assert.isFalse(yield* worktreeHas(repoTemplate.root, migrationPath(183, "Same")));

        const repoBom = yield* buildScenarioB({ merge: true, idCollision: false });
        const bomRel = migrationPath(182, "SameName");
        const bomAbs = path.join(repoBom.root, bomRel);
        const rawBytes = yield* fs.readFile(bomAbs);
        const withBom = new Uint8Array(rawBytes.length + 3);
        withBom.set([0xef, 0xbb, 0xbf], 0);
        withBom.set(rawBytes, 3);
        yield* fs.writeFile(bomAbs, withBom);

        const refusedBom = yield* runMigrationShiftCommand(repoBom.root, args({ write: true }));
        assert.strictEqual(refusedBom.exitCode, 2);
        assert.include(refusedBom.errorLines[0]!, "has manual edits in the worktree");
        assert.deepStrictEqual(yield* fs.readFile(bomAbs), withBom);
        assert.isFalse(yield* worktreeHas(repoBom.root, migrationPath(184, "SameName")));
      }).pipe(Effect.scoped),
  );

  const runCli = Effect.fn("test.runCli")(function* (cliArgs: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const proc = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [path.join(repoRoot, "scripts/migrations-shift-upstream.ts"), ...cliArgs],
            { cwd: repoRoot, stdin: "ignore" },
          ),
        );
        const [stdout, stderr, status] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(proc.stdout)),
            Stream.mkString(Stream.decodeText(proc.stderr)),
            proc.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { status: Number(status), stdout, stderr };
      }),
    );
  });

  it.effect(
    "real CLI: --help exits 0, a no-op dry-run prints one JSON document, bad input exits 2",
    () =>
      Effect.gen(function* () {
        const help = yield* runCli(["--help"]);
        assert.strictEqual(help.status, 0);
        assert.strictEqual(help.stdout, `${HELP_TEXT}\n`);

        const noop = yield* runCli([
          "--json",
          "--head",
          "HEAD",
          "--upstream",
          "HEAD",
          "--base",
          "HEAD",
        ]);
        assert.strictEqual(noop.status, 0);
        assert.strictEqual(noop.stderr, "");
        const report = decodeJson(noop.stdout) as JsonReport;
        assert.strictEqual(report.ok, true);
        assert.strictEqual(report.write, false);
        assert.strictEqual(report.mode, "shift");
        assert.deepStrictEqual(report.plan.shifts, []);
        assert.deepStrictEqual(report.references, []);
        assert.deepStrictEqual(report.applied, []);

        const unknown = yield* runCli(["--nope"]);
        assert.strictEqual(unknown.status, 2);
        assert.include(unknown.stderr, "Unknown option: --nope");

        const missingRef = yield* runCli([
          "--json",
          "--upstream",
          "refs/heads/migrations-shift-missing",
        ]);
        assert.strictEqual(missingRef.status, 2);
        assert.strictEqual(missingRef.stderr, "");
        const failure = decodeJson(missingRef.stdout) as JsonFailure;
        assert.strictEqual(failure.ok, false);
        assert.isTrue(
          failure.error.startsWith("Invalid git ref: refs/heads/migrations-shift-missing"),
        );
      }),
  );
});
