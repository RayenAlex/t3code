import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { WorkflowDefinitionProblem } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { engineTag, WORKFLOW_VERSION_DRIFT_CODE, type WorkflowDefinition } from "./workflow.ts";

const CHIEF_STEWARD_TEMPLATE_REVISION = /\bCHIEF_STEWARD_TEMPLATE_REVISION\s*=\s*(\d+)\b/;

const chiefStewardTemplateRevision = (source: string): number => {
  const match = CHIEF_STEWARD_TEMPLATE_REVISION.exec(source);
  if (match === null) return 0;
  const parsed = Number.parseInt(match[1] ?? "0", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
};

export const workflowDriftProblems = (
  files: ReadonlyArray<{
    readonly name: string;
    readonly definitions: ReadonlyArray<WorkflowDefinition>;
  }>,
  unfinished: ReadonlyArray<{ readonly workflow: string; readonly version: number }>,
  before: ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>>,
  where: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<{
  readonly problem: WorkflowDefinitionProblem;
  readonly files: ReadonlyArray<string>;
  readonly clash: boolean;
}> => {
  const nextDigest = new Map<string, string>();
  for (const file of files) {
    for (const definition of file.definitions) {
      nextDigest.set(engineTag(definition), definition.digest);
    }
  }
  const beforeDigest = new Map<string, string>();
  for (const definitions of before.values()) {
    for (const definition of definitions) {
      beforeDigest.set(engineTag(definition), definition.digest);
    }
  }
  const drifted = new Map<string, number>();
  for (const run of unfinished) {
    const tag = engineTag({ name: run.workflow, version: run.version });
    if (
      where.has(tag) &&
      beforeDigest.has(tag) &&
      nextDigest.get(tag) !== undefined &&
      beforeDigest.get(tag) !== nextDigest.get(tag)
    ) {
      drifted.set(tag, (drifted.get(tag) ?? 0) + 1);
    }
  }
  return [...drifted].map(([tag, runs]) => ({
    problem: {
      message: `${WORKFLOW_VERSION_DRIFT_CODE}: ${tag} changed while ${runs} of its runs ${runs === 1 ? "has" : "have"} not ended. Keep ${tag} unchanged and register a new version instead.`,
    },
    files: [...new Set(where.get(tag) ?? [])],
    clash: false,
  }));
};

export const chiefStewardVersionDowngradeProblem = (
  name: string,
  previous: ReadonlyArray<WorkflowDefinition>,
  definitions: ReadonlyArray<WorkflowDefinition>,
): WorkflowDefinitionProblem | undefined => {
  for (const definition of previous) {
    if (
      definition.name === "chief-steward" &&
      !definitions.some(
        (next) => next.name === definition.name && next.version >= definition.version,
      )
    ) {
      return {
        file: name,
        message: `Cannot downgrade ${engineTag(definition)}. Update your client first.`,
      };
    }
  }
  return undefined;
};

export const chiefStewardSaveGuardProblem = (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly file: string;
  readonly name: string;
  readonly source: string;
  readonly previous: ReadonlyArray<WorkflowDefinition>;
  readonly definitions: ReadonlyArray<WorkflowDefinition>;
  readonly expectedSourceSha256?: string | null | undefined;
}): Effect.Effect<WorkflowDefinitionProblem | undefined> =>
  Effect.map(
    input.fileSystem.readFile(input.file).pipe(
      Effect.map((contents) => ({
        sha256: bytesToHex(sha256(contents)),
        source: new TextDecoder().decode(contents),
      })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.result,
    ),
    (currentFile) => {
      const previousChiefVersions = input.previous
        .filter((definition) => definition.name === "chief-steward")
        .map((definition) => definition.version);
      const incomingChiefVersions = input.definitions
        .filter((definition) => definition.name === "chief-steward")
        .map((definition) => definition.version);
      if (
        previousChiefVersions.length > 0 &&
        incomingChiefVersions.length > 0 &&
        currentFile._tag === "Success" &&
        currentFile.success !== null
      ) {
        const previousMax = Math.max(...previousChiefVersions);
        const incomingMax = Math.max(...incomingChiefVersions);
        if (incomingMax === previousMax) {
          const previousRevision = chiefStewardTemplateRevision(currentFile.success.source);
          const incomingRevision = chiefStewardTemplateRevision(input.source);
          if (incomingRevision < previousRevision) {
            return {
              file: input.name,
              message: `Cannot downgrade chief-steward@${previousMax} (revision ${previousRevision} -> ${incomingRevision}). Update your client first.`,
            };
          }
        }
      }
      if (input.expectedSourceSha256 !== undefined) {
        if (
          currentFile._tag === "Failure" ||
          (currentFile.success?.sha256 ?? null) !== input.expectedSourceSha256
        ) {
          return {
            file: input.name,
            message: "The workflow file changed. Check for updates again before saving.",
          };
        }
      }
      return undefined;
    },
  );
