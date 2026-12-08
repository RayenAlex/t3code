import domesticChecklistMd from "./prompts/domestic-checklist.md?raw";
import domesticExploratoryMd from "./prompts/domestic-exploratory.md?raw";
import frontierMd from "./prompts/frontier.md?raw";

export type StewardPromptPackId = "frontier" | "domestic-exploratory" | "domestic-checklist";

export interface StewardPromptPackMeta {
  readonly id: StewardPromptPackId;
  readonly filename: string;
  readonly content: string;
  readonly charCount: number;
  readonly experimental: boolean;
}

export const STEWARD_PROMPT_PACKS: Readonly<Record<StewardPromptPackId, StewardPromptPackMeta>> = {
  frontier: {
    id: "frontier",
    filename: "frontier.md",
    content: frontierMd.trim(),
    charCount: frontierMd.trim().length,
    experimental: false,
  },
  "domestic-exploratory": {
    id: "domestic-exploratory",
    filename: "domestic-exploratory.md",
    content: domesticExploratoryMd.trim(),
    charCount: domesticExploratoryMd.trim().length,
    experimental: false,
  },
  "domestic-checklist": {
    id: "domestic-checklist",
    filename: "domestic-checklist.md",
    content: domesticChecklistMd.trim(),
    charCount: domesticChecklistMd.trim().length,
    experimental: true,
  },
};

export const STEWARD_PROMPT_PACK_LIST: ReadonlyArray<StewardPromptPackMeta> = [
  STEWARD_PROMPT_PACKS.frontier,
  STEWARD_PROMPT_PACKS["domestic-exploratory"],
  STEWARD_PROMPT_PACKS["domestic-checklist"],
];

export function normalizeStewardModelTail(rawModel: string | undefined): string {
  if (!rawModel) return "";
  const trimmed = rawModel.trim();
  if (trimmed === "") return "";
  const segments = trimmed.split(/[\\/]/).filter((part) => part.trim() !== "");
  const tail = segments.at(-1)?.trim() ?? trimmed;
  return tail.replace(/\[[^\]]*\]$/, "").toLowerCase();
}

const DOMESTIC_EXPLORATORY_RE =
  /(^|[^a-z0-9])(glm|zhipu|minimax|qwen|qmodel|kimi|moonshot|step-|hunyuan|hy4|doubao|ernie)/i;
const DOMESTIC_CHECKLIST_RE = /(^|[^a-z0-9])(deepseek)/i;

export function isDomesticModelName(rawModel: string | undefined): boolean {
  const tail = normalizeStewardModelTail(rawModel);
  if (tail === "") return false;
  return DOMESTIC_EXPLORATORY_RE.test(tail) || DOMESTIC_CHECKLIST_RE.test(tail);
}

export function resolveAutoPromptPackId(rawModel: string | undefined): StewardPromptPackId {
  const tail = normalizeStewardModelTail(rawModel);
  if (tail === "") return "frontier";
  if (DOMESTIC_CHECKLIST_RE.test(tail)) return "domestic-checklist";
  if (DOMESTIC_EXPLORATORY_RE.test(tail)) return "domestic-exploratory";
  return "frontier";
}

export function isOverthinkingReasoningValue(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "max" || normalized === "ultra";
}
