#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { PROJECT_MEMORY_EVAL_CASES } from "./cases.ts";
import { gradeProjectMemoryExtraction } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string" },
    "no-highlights": { type: "boolean" },
  },
});

if (!values.model || !values.out) {
  throw new Error("Use --model <model> --out <directory>.");
}
const model = values.model;
const outputDirectory = values.out;
const samples = Math.max(1, Number.parseInt(values.samples ?? "3", 10) || 3);
const decodeSettings = Schema.decodeUnknownSync(CodexSettings);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeResults = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        sample: Schema.Number,
        passed: Schema.Boolean,
        entryCount: Schema.Number,
        reasons: Schema.Array(Schema.String),
      }),
    ),
  ),
);

const selectedCases = PROJECT_MEMORY_EVAL_CASES.filter(
  (evalCase) => values.case === undefined || evalCase.id === values.case,
);
if (selectedCases.length === 0) {
  throw new Error(
    `Unknown --case ${values.case}. Available cases: ${PROJECT_MEMORY_EVAL_CASES.map((c) => c.id).join(", ")}`,
  );
}

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.tap(decodeResults))
      : undefined;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-memory-eval-" });
    const generation = yield* CodexTextGeneration.makeCodexTextGeneration(decodeSettings({}));
    const results = [];

    const omitHighlights = values["no-highlights"] === true;
    for (const evalCase of selectedCases) {
      for (let sample = 0; sample < samples; sample++) {
        const input = omitHighlights
          ? { ...evalCase.input, conversationHighlights: undefined }
          : evalCase.input;
        if (
          input.checkpointFiles.length === 0 &&
          input.explicitNotes.length === 0 &&
          (input.conversationHighlights?.length ?? 0) === 0
        ) {
          const grade = gradeProjectMemoryExtraction(evalCase, []);
          results.push({
            id: evalCase.id,
            sample,
            passed: grade.passed,
            entryCount: 0,
            reasons: grade.reasons,
            entries: [],
          });
          continue;
        }
        const generated = yield* generation.extractProjectMemory({
          cwd,
          projectId: ProjectId.make("project:eval"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          ...input,
        });
        const grade = gradeProjectMemoryExtraction(evalCase, generated.entries);
        results.push({
          id: evalCase.id,
          sample,
          passed: grade.passed,
          entryCount: generated.entries.length,
          reasons: grade.reasons,
          entries: generated.entries,
        });
      }
    }

    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(outputDirectory, "results.json"),
      yield* encodeReport(results),
    );
    if (baseline !== undefined) {
      yield* fs.writeFileString(path.join(outputDirectory, "baseline.json"), baseline);
    }
    yield* Effect.log(
      `${results.filter((row) => row.passed).length}/${results.length} passed; results in ${outputDirectory}`,
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-project-memory-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
