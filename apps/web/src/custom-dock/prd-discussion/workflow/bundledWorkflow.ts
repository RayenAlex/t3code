import type { WorkflowDefinitionFiles, WorkflowDefinitionProblem } from "@t3tools/contracts";
import domesticChecklistPromptMd from "../steward/prompts/domestic-checklist.md?raw";
import domesticExploratoryPromptMd from "../steward/prompts/domestic-exploratory.md?raw";
import frontierPromptMd from "../steward/prompts/frontier.md?raw";
import chiefStewardWorkflowTemplate from "./chief-steward.template.txt?raw";
import prdDiscussionWorkflowTemplate from "./prd-discussion.template.txt?raw";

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

function buildChiefStewardWorkflowSource(template: string): string {
  let built = template;
  for (const [placeholder, rawMarkdown] of PROMPT_PACK_PLACEHOLDERS) {
    built = replaceTemplatePlaceholderOnce(
      built,
      placeholder,
      serializeMarkdownAsMultilineArrayExpr(rawMarkdown),
    );
  }
  return built;
}

const CHIEF_STEWARD_WORKFLOW_FILENAME = "chief-steward.ts";
const CHIEF_STEWARD_TARGET_VERSIONS: ReadonlyArray<string> = [
  "chief-steward@1",
  "chief-steward@2",
  "chief-steward@3",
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

export type WorkflowInstallInspection =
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
  targetSource: string = PRD_DISCUSSION_WORKFLOW_SOURCE,
  targetFilename: string = PRD_DISCUSSION_WORKFLOW_FILENAME,
  targetVersions: ReadonlyArray<string> = PRD_DISCUSSION_TARGET_VERSIONS,
): WorkflowInstallInspection {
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

  if (existingFile.source === targetSource) {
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
  targetFilename: string = PRD_DISCUSSION_WORKFLOW_FILENAME,
  targetVersions: ReadonlyArray<string> = PRD_DISCUSSION_TARGET_VERSIONS,
): ReadbackVerificationResult {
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
    ok: problems.length === 0 && missingVersions.length === 0,
    fileMissing: false,
    workflows: file.workflows,
    problems,
    missingVersions,
  };
}

function splitLines(text: string): ReadonlyArray<string> {
  if (text === "") return [];
  return text.split("\n");
}

function computeLineOps(
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
): ReadonlyArray<LineDiffRow> {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rows: Array<LineDiffRow> = [];
  for (let i = 0; i < prefix; i++) {
    rows.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: oldLines[i]! });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n === 0) {
    return rows;
  }

  if (m * n <= 250_000) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        rows.push({
          kind: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midOld[i]!,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        rows.push({
          kind: "removed",
          oldLine: prefix + i + 1,
          newLine: null,
          text: midOld[i]!,
        });
        i += 1;
      } else {
        rows.push({
          kind: "added",
          oldLine: null,
          newLine: prefix + j + 1,
          text: midNew[j]!,
        });
        j += 1;
      }
    }
    while (i < m) {
      rows.push({ kind: "removed", oldLine: prefix + i + 1, newLine: null, text: midOld[i]! });
      i += 1;
    }
    while (j < n) {
      rows.push({ kind: "added", oldLine: null, newLine: prefix + j + 1, text: midNew[j]! });
      j += 1;
    }
  } else {
    for (let i = 0; i < m; i++) {
      rows.push({ kind: "removed", oldLine: prefix + i + 1, newLine: null, text: midOld[i]! });
    }
    for (let j = 0; j < n; j++) {
      rows.push({ kind: "added", oldLine: null, newLine: prefix + j + 1, text: midNew[j]! });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    rows.push({
      kind: "context",
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: oldLines[oldIdx]!,
    });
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
