import type { ProjectMemoryExtractedCandidate } from "@t3tools/provider-core/server/textGeneration";
import type { ProjectMemoryEvalCase } from "./cases.ts";

export interface ProjectMemoryGradeResult {
  readonly passed: boolean;
  readonly reasons: ReadonlyArray<string>;
}

const CHANGELOG_ONLY_RE =
  /^(?:updated|modified|changed|edited|added|implemented)\s+\d+\s+files?\b/i;

export function gradeProjectMemoryExtraction(
  evalCase: ProjectMemoryEvalCase,
  entries: ReadonlyArray<ProjectMemoryExtractedCandidate>,
): ProjectMemoryGradeResult {
  const reasons: string[] = [];

  if (evalCase.kind === "control_noise") {
    if (entries.length > (evalCase.expectedMaxEntries ?? 0)) {
      reasons.push(`expected 0 entries for noise control, got ${entries.length}`);
    }
    return { passed: reasons.length === 0, reasons };
  }

  const minEntries = evalCase.expectedMinEntries ?? 1;
  const maxEntries = evalCase.expectedMaxEntries ?? 3;
  if (entries.length < minEntries) {
    reasons.push(`expected at least ${minEntries} entries, got ${entries.length}`);
  }
  if (entries.length > maxEntries) {
    reasons.push(`expected at most ${maxEntries} entries, got ${entries.length}`);
  }

  if (evalCase.expectedCategories && evalCase.expectedCategories.length > 0 && entries.length > 0) {
    const expected = new Set(evalCase.expectedCategories);
    if (!entries.some((entry) => expected.has(entry.category))) {
      reasons.push(
        `none of the entries matched expected categories [${evalCase.expectedCategories.join(", ")}]`,
      );
    }
  }

  const combinedText = entries
    .map((entry) => `${entry.title}\n${entry.body}\n${entry.tags.join(" ")}`)
    .join("\n")
    .toLowerCase();

  for (const keyword of evalCase.requiredKeywords ?? []) {
    if (!combinedText.includes(keyword.toLowerCase())) {
      reasons.push(`missing expected concept keyword '${keyword}'`);
    }
  }

  const observedPaths = new Set([
    ...evalCase.input.checkpointFiles.map((file) => file.path),
    ...evalCase.input.explicitNotes.flatMap((note) =>
      (note.files ?? []).map((file) => file.relativePath),
    ),
  ]);
  for (const entry of entries) {
    if (CHANGELOG_ONLY_RE.test(entry.title.trim())) {
      reasons.push(`changelog-style title rejected: ${entry.title}`);
    }
    for (const file of entry.files) {
      if (observedPaths.size > 0 && !observedPaths.has(file.relativePath)) {
        reasons.push(`file anchor '${file.relativePath}' not present in evidence`);
      }
    }
  }

  return { passed: reasons.length === 0, reasons };
}
