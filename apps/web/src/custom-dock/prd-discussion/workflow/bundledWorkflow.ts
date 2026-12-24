import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type {
  WorkflowDefinitionFiles,
  WorkflowDefinitionProblem,
} from "@t3tools/contracts/workflow";
import { diffArrays } from "diff";
import domesticChecklistPromptMd from "../steward/prompts/domestic-checklist.md?raw";
import domesticExploratoryPromptMd from "../steward/prompts/domestic-exploratory.md?raw";
import frontierPromptMd from "../steward/prompts/frontier.md?raw";
import chiefStewardWorkflowTemplate from "./chief-steward.template.txt?raw";
import prdDiscussionWorkflowTemplate from "./prd-discussion.template.txt?raw";
import chiefStewardV5HostVerifierRaw from "./v5/hostVerifier.ts?raw";
import chiefStewardV5KernelRaw from "./v5/kernel.ts?raw";
import chiefStewardV5OrchestratorTemplate from "./v5/chiefStewardV5.template.txt?raw";
import chiefStewardV6HostVerifierRaw from "./v6/hostVerifier.ts?raw";
import chiefStewardV6KernelRaw from "./v6/kernel.ts?raw";
import chiefStewardV6OrchestratorTemplate from "./v6/chiefStewardV6.template.txt?raw";
import chiefStewardV7HostVerifierRaw from "./v7/hostVerifier.ts?raw";
import chiefStewardV7KernelRaw from "./v7/kernel.ts?raw";
import chiefStewardV7OrchestratorTemplate from "./v7/chiefStewardV7.template.txt?raw";

export interface BundledWorkflowSpec {
  readonly id: string;
  readonly filename: string;
  readonly targetVersions: ReadonlyArray<string>;
  readonly source: string;
}

export const PRD_DISCUSSION_WORKFLOW_FILENAME = "prd-discussion.ts";
const PRD_DISCUSSION_TARGET_VERSIONS: ReadonlyArray<string> = [
  "prd-discussion@1",
  "prd-discussion@2",
];
export const PRD_DISCUSSION_WORKFLOW_SOURCE = prdDiscussionWorkflowTemplate;
export const PRD_DISCUSSION_BUNDLE: BundledWorkflowSpec = {
  id: "prd-discussion",
  filename: PRD_DISCUSSION_WORKFLOW_FILENAME,
  targetVersions: PRD_DISCUSSION_TARGET_VERSIONS,
  source: PRD_DISCUSSION_WORKFLOW_SOURCE,
};

const PROMPT_PACK_PLACEHOLDERS: ReadonlyArray<readonly [placeholder: string, rawMarkdown: string]> =
  [
    ['"__CHIEF_STEWARD_PROMPT_PACK_FRONTIER__"', frontierPromptMd],
    ['"__CHIEF_STEWARD_PROMPT_PACK_DOMESTIC_EXPLORATORY__"', domesticExploratoryPromptMd],
    ['"__CHIEF_STEWARD_PROMPT_PACK_DOMESTIC_CHECKLIST__"', domesticChecklistPromptMd],
  ];

function serializeMarkdownAsMultilineArrayExpr(rawMarkdown: string): string {
  const normalized = rawMarkdown.replace(/\r\n/g, "\n").trim();
  const lines = normalized === "" ? [""] : normalized.split("\n");
  const serializedLines = lines.map((line) => `  ${JSON.stringify(line)},`).join("\n");
  return `[\n${serializedLines}\n].join("\\n")`;
}

function replaceTemplatePlaceholderOnce(
  source: string,
  placeholder: string,
  replacement: string,
): string {
  let matchCount = 0;
  let searchFrom = 0;
  while (true) {
    const idx = source.indexOf(placeholder, searchFrom);
    if (idx === -1) break;
    matchCount += 1;
    searchFrom = idx + placeholder.length;
  }
  if (matchCount !== 1) {
    throw new Error(
      `Expected placeholder ${placeholder} exactly once in chief-steward.template.txt, found ${matchCount}.`,
    );
  }
  return source.replace(placeholder, () => replacement);
}

function stripModuleSyntaxForInlineBundle(rawTs: string): string {
  return rawTs
    .replace(/\r\n/g, "\n")
    .replace(/^\s*import\s+type\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+[^;\n]+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+(?=(?:async|const|let|var|function|type|interface|class)\b)/gm, "")
    .trim();
}

function buildChiefStewardV5Section(): string {
  const kernelBody = stripModuleSyntaxForInlineBundle(chiefStewardV5KernelRaw);
  const verifierBody = stripModuleSyntaxForInlineBundle(chiefStewardV5HostVerifierRaw);
  const orchestratorBody = chiefStewardV5OrchestratorTemplate.replace(/\r\n/g, "\n").trim();
  return [
    "// --- chief-steward@5 (isolated module; v1-v4 above remain frozen) ---",
    "const __chiefStewardV5Module = (() => {",
    `const implementationDigest = "${workflowSourceHash(chiefStewardV5KernelRaw + chiefStewardV5HostVerifierRaw + chiefStewardV5OrchestratorTemplate)}";`,
    kernelBody,
    verifierBody,
    orchestratorBody,
    "  return { chiefStewardV5, __chiefStewardV5Internal };",
    "})();",
    "const chiefStewardV5 = __chiefStewardV5Module.chiefStewardV5;",
    "export const __chiefStewardV5Internal = __chiefStewardV5Module.__chiefStewardV5Internal;",
  ].join("\n\n");
}

function buildChiefStewardV6Section(kernel: string): string {
  const frozenVerifier = chiefStewardV6HostVerifierRaw.replace(
    "    } catch {}\n    const parent = pathMod.dirname(cursor);",
    "    } catch {\n      // continue walking up to root\n    }\n    const parent = pathMod.dirname(cursor);",
  );
  const kernelBody = stripModuleSyntaxForInlineBundle(kernel);
  const verifierBody = stripModuleSyntaxForInlineBundle(frozenVerifier);
  const orchestratorBody = chiefStewardV6OrchestratorTemplate.replace(/\r\n/g, "\n").trim();
  return [
    "// --- chief-steward@6 (isolated module; v1-v5 above remain frozen) ---",
    "const __chiefStewardV6Module = (() => {",
    `const implementationDigest = "${workflowSourceHash(kernel + frozenVerifier + chiefStewardV6OrchestratorTemplate)}";`,
    kernelBody,
    verifierBody,
    orchestratorBody,
    "  return { chiefStewardV6, __chiefStewardV6Internal };",
    "})();",
    "const chiefStewardV6 = __chiefStewardV6Module.chiefStewardV6;",
    "export const __chiefStewardV6Internal = __chiefStewardV6Module.__chiefStewardV6Internal;",
  ].join("\n\n");
}

function buildChiefStewardV7Section(): string {
  const kernelBody = stripModuleSyntaxForInlineBundle(chiefStewardV7KernelRaw);
  const verifierBody = stripModuleSyntaxForInlineBundle(chiefStewardV7HostVerifierRaw);
  const orchestratorBody = chiefStewardV7OrchestratorTemplate.replace(/\r\n/g, "\n").trim();
  return [
    "// --- chief-steward@7 (isolated module; v1-v6 above remain frozen) ---",
    "const __chiefStewardV7Module = (() => {",
    `const implementationDigest = "${workflowSourceHash(chiefStewardV7KernelRaw + chiefStewardV7HostVerifierRaw + chiefStewardV7OrchestratorTemplate)}";`,
    kernelBody,
    verifierBody,
    orchestratorBody,
    "  return { chiefStewardV7, __chiefStewardV7Internal };",
    "})();",
    "const chiefStewardV7 = __chiefStewardV7Module.chiefStewardV7;",
    "export const __chiefStewardV7Internal = __chiefStewardV7Module.__chiefStewardV7Internal;",
  ].join("\n\n");
}

export function buildChiefStewardWorkflowSource(
  template: string,
  kernel = chiefStewardV6KernelRaw,
): string {
  let built = template;
  for (const [placeholder, rawMarkdown] of PROMPT_PACK_PLACEHOLDERS) {
    built = replaceTemplatePlaceholderOnce(
      built,
      placeholder,
      serializeMarkdownAsMultilineArrayExpr(rawMarkdown),
    );
  }
  built = replaceTemplatePlaceholderOnce(
    built,
    "const CHIEF_STEWARD_TEMPLATE_REVISION = 4;",
    "const CHIEF_STEWARD_TEMPLATE_REVISION = 9;",
  );
  built = replaceTemplatePlaceholderOnce(
    built,
    "export default [chiefStewardV1, chiefStewardV2, chiefStewardV3, chiefStewardV4];",
    `${buildChiefStewardV5Section()}\n\n${buildChiefStewardV6Section(kernel)}\n\n${buildChiefStewardV7Section()}\n\nexport default [chiefStewardV1, chiefStewardV2, chiefStewardV3, chiefStewardV4, chiefStewardV5, chiefStewardV6, chiefStewardV7];`,
  );
  return built;
}

const CHIEF_STEWARD_WORKFLOW_FILENAME = "chief-steward.ts";
const CHIEF_STEWARD_TARGET_VERSIONS: ReadonlyArray<string> = [
  "chief-steward@1",
  "chief-steward@2",
  "chief-steward@3",
  "chief-steward@4",
  "chief-steward@5",
  "chief-steward@6",
  "chief-steward@7",
];
export const CHIEF_STEWARD_WORKFLOW_SOURCE = buildChiefStewardWorkflowSource(
  chiefStewardWorkflowTemplate,
);
export const CHIEF_STEWARD_BUNDLE: BundledWorkflowSpec = {
  id: "chief-steward",
  filename: CHIEF_STEWARD_WORKFLOW_FILENAME,
  targetVersions: CHIEF_STEWARD_TARGET_VERSIONS,
  source: CHIEF_STEWARD_WORKFLOW_SOURCE,
};

const TEMPLATE_REVISION_RE = /\bCHIEF_STEWARD_TEMPLATE_REVISION\s*=\s*(\d+)\b/;

export function workflowTemplateRevision(source: string): number {
  const match = TEMPLATE_REVISION_RE.exec(source);
  if (match === null) return 0;
  const parsed = Number.parseInt(match[1] ?? "0", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function workflowSourceHash(source: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(source)));
}

export function highestWorkflowVersion(tags: ReadonlyArray<string>, id: string): number | null {
  const prefix = `${id}@`;
  let highest: number | null = null;
  for (const tag of tags) {
    if (!tag.startsWith(prefix)) continue;
    const version = Number(tag.slice(prefix.length));
    if (Number.isSafeInteger(version) && version > (highest ?? 0)) highest = version;
  }
  return highest;
}

export function workflowInstallStatus(
  files: WorkflowDefinitionFiles | null,
  target: BundledWorkflowSpec,
) {
  const file = files?.files.find((entry) => entry.name === target.filename);
  const installedVersion = highestWorkflowVersion(
    files?.files.flatMap((entry) => entry.workflows) ?? [],
    target.id,
  );
  const latest = highestWorkflowVersion(target.targetVersions, target.id);
  const installedRevision = file === undefined ? null : workflowTemplateRevision(file.source);
  const bundledRevision = workflowTemplateRevision(target.source);
  const sameVersionNewerRevision =
    installedVersion !== null &&
    latest !== null &&
    installedVersion === latest &&
    installedRevision !== null &&
    installedRevision > bundledRevision;
  const revisionOutdated =
    installedVersion !== null &&
    latest !== null &&
    installedVersion === latest &&
    installedRevision !== null &&
    installedRevision < bundledRevision;
  const sourceStatus: "newer" | "unknown" | "current" | "different" =
    (installedVersion !== null && latest !== null && installedVersion > latest) ||
    sameVersionNewerRevision
      ? "newer"
      : file === undefined
        ? "unknown"
        : workflowSourceHash(file.source) === workflowSourceHash(target.source)
          ? "current"
          : "different";
  return {
    installedVersion,
    installedRevision,
    bundledRevision,
    revisionOutdated,
    sourceStatus,
  } as const;
}

export type WorkflowInstallInspection =
  | { readonly kind: "newer_version" }
  | {
      readonly kind: "blocked_single_mode";
      readonly existingFileName: string | null;
      readonly directory: string;
    }
  | {
      readonly kind: "blocked_duplicate_workflow";
      readonly conflictingFileName: string;
      readonly conflictingVersion: string;
    }
  | {
      readonly kind: "already_up_to_date";
      readonly fileName: string;
      readonly workflows: ReadonlyArray<string>;
    }
  | {
      readonly kind: "ready_create";
      readonly fileName: string;
    }
  | {
      readonly kind: "ready_repair";
      readonly fileName: string;
      readonly existingProblems: ReadonlyArray<WorkflowDefinitionProblem>;
    }
  | {
      readonly kind: "needs_diff_confirm";
      readonly fileName: string;
      readonly remoteSource: string;
      readonly revision: number;
      readonly remoteWorkflows: ReadonlyArray<string>;
    };

export interface LineDiffRow {
  readonly kind: "context" | "added" | "removed";
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

export interface LineDiffHunk {
  readonly header: string;
  readonly rows: ReadonlyArray<LineDiffRow>;
}

export interface LineDiffResult {
  readonly addedCount: number;
  readonly removedCount: number;
  readonly hunks: ReadonlyArray<LineDiffHunk>;
}

export interface ReadbackVerificationResult {
  readonly ok: boolean;
  readonly fileMissing: boolean;
  readonly workflows: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<WorkflowDefinitionProblem>;
  readonly missingVersions: ReadonlyArray<string>;
}

function hasTargetWorkflowVersions(
  workflows: ReadonlyArray<string>,
  targetVersions: ReadonlyArray<string> = PRD_DISCUSSION_TARGET_VERSIONS,
): boolean {
  return targetVersions.every((version) => workflows.includes(version));
}

export function inspectWorkflowInstallTarget(
  filesResult: WorkflowDefinitionFiles,
  target: BundledWorkflowSpec = PRD_DISCUSSION_BUNDLE,
): WorkflowInstallInspection {
  const { filename: targetFilename, targetVersions } = target;
  const { sourceStatus } = workflowInstallStatus(filesResult, target);
  if (sourceStatus === "newer") return { kind: "newer_version" };
  if (filesResult.single) {
    const singleFile = filesResult.files[0];
    if (singleFile === undefined || singleFile.name !== targetFilename) {
      return {
        kind: "blocked_single_mode",
        existingFileName: singleFile?.name ?? null,
        directory: filesResult.directory,
      };
    }
  }

  for (const file of filesResult.files) {
    if (file.name === targetFilename) continue;
    const conflict = file.workflows.find((version) => targetVersions.includes(version));
    if (conflict !== undefined) {
      return {
        kind: "blocked_duplicate_workflow",
        conflictingFileName: file.name,
        conflictingVersion: conflict,
      };
    }
  }

  const existingFile = filesResult.files.find((file) => file.name === targetFilename);
  if (existingFile === undefined) {
    return {
      kind: "ready_create",
      fileName: targetFilename,
    };
  }

  if (sourceStatus === "current") {
    const existingProblems = [...filesResult.problems, ...existingFile.problems];
    if (
      existingProblems.length === 0 &&
      hasTargetWorkflowVersions(existingFile.workflows, targetVersions)
    ) {
      return {
        kind: "already_up_to_date",
        fileName: targetFilename,
        workflows: existingFile.workflows,
      };
    }
    return {
      kind: "ready_repair",
      fileName: targetFilename,
      existingProblems,
    };
  }

  return {
    kind: "needs_diff_confirm",
    fileName: targetFilename,
    remoteSource: existingFile.source,
    revision: filesResult.revision,
    remoteWorkflows: existingFile.workflows,
  };
}

export function verifyInstalledReadback(
  filesResult: WorkflowDefinitionFiles,
  target: BundledWorkflowSpec = PRD_DISCUSSION_BUNDLE,
): ReadbackVerificationResult {
  const { filename: targetFilename, targetVersions } = target;
  const file = filesResult.files.find((entry) => entry.name === targetFilename);
  if (file === undefined) {
    return {
      ok: false,
      fileMissing: true,
      workflows: [],
      problems: filesResult.problems,
      missingVersions: targetVersions,
    };
  }

  const problems = [...filesResult.problems, ...file.problems];
  const missingVersions = targetVersions.filter((version) => !file.workflows.includes(version));
  return {
    ok:
      problems.length === 0 &&
      missingVersions.length === 0 &&
      workflowInstallStatus(filesResult, target).sourceStatus === "current",
    fileMissing: false,
    workflows: file.workflows,
    problems,
    missingVersions,
  };
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.split("\n");
}

function computeLineOps(oldLines: string[], newLines: string[]): ReadonlyArray<LineDiffRow> {
  const changes = diffArrays(oldLines, newLines, { maxEditLength: 4096 }) ?? [
    { value: oldLines, removed: true, added: false },
    { value: newLines, removed: false, added: true },
  ];
  let oldLine = 0;
  let newLine = 0;
  const rows: LineDiffRow[] = [];
  for (const change of changes) {
    for (const text of change.value) {
      rows.push({
        kind: change.added ? "added" : change.removed ? "removed" : "context",
        oldLine: change.added ? null : ++oldLine,
        newLine: change.removed ? null : ++newLine,
        text,
      });
    }
  }
  return rows;
}

export function computeLineDiff(
  oldText: string,
  newText: string,
  contextLines = 3,
): LineDiffResult {
  const allRows = computeLineOps(splitLines(oldText), splitLines(newText));
  let addedCount = 0;
  let removedCount = 0;
  const changedIndices: Array<number> = [];
  for (let idx = 0; idx < allRows.length; idx++) {
    const row = allRows[idx]!;
    if (row.kind === "added") {
      addedCount += 1;
      changedIndices.push(idx);
    } else if (row.kind === "removed") {
      removedCount += 1;
      changedIndices.push(idx);
    }
  }

  if (changedIndices.length === 0) {
    return { addedCount: 0, removedCount: 0, hunks: [] };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(allRows.length - 1, idx + contextLines);
    const prev = ranges.at(-1);
    if (prev !== undefined && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: Array<LineDiffHunk> = ranges.map((range) => {
    const slice = allRows.slice(range.start, range.end + 1);
    const firstOld = slice.find((r) => r.oldLine !== null)?.oldLine ?? 1;
    const firstNew = slice.find((r) => r.newLine !== null)?.newLine ?? 1;
    const oldSpan = slice.filter((r) => r.oldLine !== null).length;
    const newSpan = slice.filter((r) => r.newLine !== null).length;
    return {
      header: `@@ -${firstOld},${oldSpan} +${firstNew},${newSpan} @@`,
      rows: slice,
    };
  });

  return { addedCount, removedCount, hunks };
}
