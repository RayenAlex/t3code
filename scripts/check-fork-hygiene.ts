import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  DEFAULT_BASELINE_PATH,
  DEFAULT_BASE_REF,
  runForkHygieneCheck,
  type CheckMode,
} from "./fork-hygiene-core.ts";

interface CliArgs {
  readonly mode: CheckMode;
  readonly repoRoot: string | null;
  readonly baseRef: string;
  readonly commitRef: string;
  readonly baselinePath: string;
  readonly trustedBaselineRef: string | undefined;
  readonly bootstrapBaseline: boolean;
  readonly writeBaseline: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let mode: CheckMode = "worktree";
  let repoRoot: string | null = null;
  let baseRef = DEFAULT_BASE_REF;
  let commitRef = "HEAD";
  let baselinePath = DEFAULT_BASELINE_PATH;
  let trustedBaselineRef: string | undefined = undefined;
  let bootstrapBaseline = false;
  let writeBaseline = false;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--staged") {
      mode = "staged";
    } else if (arg === "--worktree") {
      mode = "worktree";
    } else if (arg === "--repo-root") {
      const next = argv[index + 1];
      if (!next) throw new Error("--repo-root requires a value");
      repoRoot = next;
      index += 1;
    } else if (arg === "--commit") {
      mode = "commit";
      const next = argv[index + 1];
      if (next && !next.startsWith("--")) {
        commitRef = next;
        index += 1;
      }
    } else if (arg === "--base-ref") {
      const next = argv[index + 1];
      if (!next) throw new Error("--base-ref requires a value");
      baseRef = next;
      index += 1;
    } else if (arg === "--baseline") {
      const next = argv[index + 1];
      if (!next) throw new Error("--baseline requires a value");
      baselinePath = next;
      index += 1;
    } else if (arg === "--trusted-baseline-ref") {
      const next = argv[index + 1];
      if (!next) throw new Error("--trusted-baseline-ref requires a value");
      trustedBaselineRef = next;
      index += 1;
    } else if (arg === "--bootstrap-baseline") {
      bootstrapBaseline = true;
    } else if (arg === "--write-baseline") {
      writeBaseline = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    mode,
    repoRoot,
    baseRef,
    commitRef,
    baselinePath,
    trustedBaselineRef,
    bootstrapBaseline,
    writeBaseline,
    json,
    help,
  };
}

function formatJsonPretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    yield* Console.log(
      "Usage: node scripts/check-fork-hygiene.ts [--staged | --worktree | --commit <rev>] [--repo-root <dir>] [--base-ref <ref>] [--baseline <path>] [--trusted-baseline-ref <ref>] [--bootstrap-baseline | --write-baseline] [--json]",
    );
    return;
  }

  const defaultRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const repoRoot = args.repoRoot !== null ? path.resolve(args.repoRoot) : defaultRoot;
  const result = yield* runForkHygieneCheck({
    repoRoot,
    mode: args.mode,
    baseRef: args.baseRef,
    commitRef: args.commitRef,
    baselinePath: args.baselinePath,
    trustedBaselineRef: args.trustedBaselineRef,
    allowBaselineExpansion: args.writeBaseline || args.bootstrapBaseline,
  });

  if (args.writeBaseline) {
    if (
      result.violations.some(
        (violation) =>
          violation.kind === "missing-base-ref" ||
          violation.kind === "invalid-diff" ||
          violation.kind === "unreadable-file",
      )
    ) {
      for (const violation of result.violations) {
        yield* Console.error(`fork-hygiene [${violation.kind}] ${violation.detail}`);
      }
      process.exitCode = 1;
      return;
    }
    const targetPath = path.join(repoRoot, args.baselinePath);
    yield* fs.writeFileString(targetPath, `${formatJsonPretty(result.observedBaseline)}\n`);
    const totalSuppressions = result.observedBaseline.suppressions.reduce(
      (sum, entry) => sum + entry.count,
      0,
    );
    const totalComments = result.observedBaseline.forkComments.reduce(
      (sum, entry) => sum + entry.count,
      0,
    );
    yield* Console.log(
      `Wrote ${args.baselinePath}: ${result.observedBaseline.suppressions.length} suppression entries (${totalSuppressions} total), ${result.observedBaseline.forkComments.length} fork comment entries (${totalComments} total).`,
    );
    return;
  }

  if (args.json) {
    yield* Console.log(formatJsonPretty(result));
  } else if (result.ok) {
    const suppCount = result.observedBaseline.suppressions.reduce((s, e) => s + e.count, 0);
    const commentCount = result.observedBaseline.forkComments.reduce((s, e) => s + e.count, 0);
    yield* Console.log(
      `fork-hygiene: pass (${args.mode}, base ${result.mergeBase?.slice(0, 12)}, ${result.checkedFiles.length} files, ${suppCount} tracked suppressions, ${commentCount} tracked fork comments)`,
    );
  } else {
    yield* Console.error(
      `fork-hygiene: FAIL (${result.violations.length} violation(s) against ${result.baseRef}):`,
    );
    for (const violation of result.violations) {
      const loc =
        violation.line !== undefined ? `${violation.path}:${violation.line}` : violation.path;
      yield* Console.error(`  - [${violation.kind}] ${loc}: ${violation.detail}`);
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
});

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
