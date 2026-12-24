import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useEnvironmentThread } from "../../../state/threads";
import { deriveActivitySnapshot, type LiveActivityAction } from "../../core/activity";
import { derivePlanSnapshot } from "../../core/plans";
import { useDockCopy } from "../../host/panelContext";
import type { PlanStep } from "../../host/types";
import { parseStewardStepName } from "./stewardSteps";

export interface SanitizedSubStep {
  readonly id: string;
  readonly label: string;
  readonly stage: PlanStep["stage"];
}

export interface LiveThreadProgressSnapshot {
  readonly subscribed: boolean;
  readonly currentActionText: string;
  readonly toolCount: number;
  readonly subSteps: ReadonlyArray<SanitizedSubStep>;
  readonly doneCount: number;
  readonly totalCount: number;
}

type CommandAllowlistBucket =
  | "tests"
  | "quality"
  | "scenarios"
  | "i18n"
  | "tla"
  | "git_check"
  | "git_commit"
  | "search"
  | "generic";

const COMMAND_ALLOWLIST_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly bucket: CommandAllowlistBucket;
}> = [
  {
    pattern:
      /^(?:(?:vp|pnpm|npm|bun|yarn|npx)\s+(?:run\s+)?)?(?:test|vitest|jest|pytest|go\s+test|cargo\s+test)\b/i,
    bucket: "tests",
  },
  {
    pattern:
      /^(?:(?:vp|pnpm|npm|bun)\s+(?:run\s+)?)?(?:check(?::changed)?|lint|typecheck|oxlint|eslint|tsc|effect-tsgo)\b/i,
    bucket: "quality",
  },
  {
    pattern: /^(?:(?:vp|pnpm)\s+run\s+)?scenarios(?::prove)?\b|^e2e\b/i,
    bucket: "scenarios",
  },
  {
    pattern: /^(?:(?:vp|pnpm)\s+run\s+)?i18n(?::check|:generate)?\b|check-zh-i18n/i,
    bucket: "i18n",
  },
  {
    pattern: /^(?:java\b.*tlc2|tlc\b)/i,
    bucket: "tla",
  },
  {
    pattern: /^git\s+(?:status|diff|log|show|rev-parse|branch)\b/i,
    bucket: "git_check",
  },
  {
    pattern: /^git\s+(?:add|commit)\b/i,
    bucket: "git_commit",
  },
  {
    pattern: /^(?:rg|grep|fd|find|ls|cat|head|tail|sed)\b/i,
    bucket: "search",
  },
];

function classifyCommandAllowlistBucket(
  rawCommand: string | null | undefined,
): CommandAllowlistBucket {
  if (!rawCommand) return "generic";
  const trimmed = rawCommand.trim();
  if (trimmed === "") return "generic";
  const segments = trimmed
    .split(/&&|\|\||;/)
    .map((s) => s.trim())
    .filter((s) => s !== "" && !/^cd\s+\S+$/i.test(s));
  for (const segment of segments) {
    for (const rule of COMMAND_ALLOWLIST_PATTERNS) {
      if (rule.pattern.test(segment)) {
        return rule.bucket;
      }
    }
  }
  return "generic";
}

export function sanitizeCommandDetailToHuman(
  rawDetail: string | null | undefined,
  copy: ReturnType<typeof useDockCopy>,
): string {
  const bucket = classifyCommandAllowlistBucket(rawDetail);
  switch (bucket) {
    case "tests":
      return copy.stewardLiveCmdTests;
    case "quality":
      return copy.stewardLiveCmdQuality;
    case "scenarios":
      return copy.stewardLiveCmdScenarios;
    case "i18n":
      return copy.stewardLiveCmdI18n;
    case "tla":
      return copy.stewardLiveCmdTla;
    case "git_check":
      return copy.stewardLiveCmdGitCheck;
    case "git_commit":
      return copy.stewardLiveCmdGitCommit;
    case "search":
      return copy.stewardLiveCmdSearch;
    case "generic":
      return copy.stewardLiveCmdGeneric;
  }
}

function sanitizeLiveActionToHuman(
  action: LiveActivityAction | null,
  copy: ReturnType<typeof useDockCopy>,
): string {
  if (action === null) return copy.stewardLiveActionWorking;
  switch (action.kind) {
    case "needs_you":
      return copy.stewardLiveActionNeedsYou;
    case "queued":
      return copy.stewardLiveActionQueued;
    case "starting":
      return copy.stewardLiveActionStarting;
    case "thinking":
      return copy.stewardLiveActionThinking;
    case "replying":
      return copy.stewardLiveActionReplying;
    case "command":
      return sanitizeCommandDetailToHuman(action.detail, copy);
    case "file_change":
      return copy.stewardLiveActionEditing;
    case "search":
      return copy.stewardLiveActionSearching;
    case "tool":
      return copy.stewardLiveActionTool;
    case "subagent":
      return copy.stewardLiveActionSubagent;
  }
}

const JSON_FIELD_RE = /"[\w-]+"\s*:/;
const KNOWN_TOOL_RE =
  /(?:^|\s)(?:(?:pnpm|npm|npx|bun|yarn|vp)\s+\S+|(?:vitest|jest|pytest)\b|(?:git|rg|node)\s+)/i;
const COMMAND_LINE_RE =
  /^[^\s"']{1,40}\s+(?:-{1,2}[\w-]+|https?:\/\/|@[\w./@-]+|(?:(?:[\w.@~-]+\/)+[\w.@~-]+|\w+)\.(?:sh|bash|zsh|py|rb|pl|js|mjs|cjs|ts|mts)\b)/;

export function sanitizeSubStepLabel(label: string, copy: ReturnType<typeof useDockCopy>): string {
  const collapsed = label.replaceAll(/\s+/g, " ").trim();
  if (collapsed === "") return copy.stewardLiveActionWorking;
  if (parseStewardStepName(collapsed) !== null) return copy.stewardLiveActionWorking;
  const plain = collapsed.replaceAll("`", "");
  if (
    collapsed.startsWith("{") ||
    collapsed.startsWith("[") ||
    JSON_FIELD_RE.test(plain) ||
    KNOWN_TOOL_RE.test(plain) ||
    COMMAND_LINE_RE.test(plain)
  ) {
    return sanitizeCommandDetailToHuman(collapsed, copy);
  }
  return collapsed;
}

export function useLiveThreadProgress(options: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly enabled: boolean;
  readonly fallbackDescription?: string | undefined;
}): LiveThreadProgressSnapshot {
  const copy = useDockCopy();
  const nowMinute = useNowMinute();
  const active = options.enabled && options.environmentId !== null && options.threadId !== null;
  const threadState = useEnvironmentThread(
    active ? options.environmentId : null,
    active ? options.threadId : null,
  );

  if (!active) {
    return {
      subscribed: false,
      currentActionText: options.fallbackDescription ?? copy.stewardLiveActionWorking,
      toolCount: 0,
      subSteps: [],
      doneCount: 0,
      totalCount: 0,
    };
  }

  const projection = Option.getOrNull(threadState.data);
  const parsedMinuteMs = Date.parse(`${nowMinute}:00.000Z`);
  const nowMs =
    options.environmentId !== null && Number.isFinite(parsedMinuteMs)
      ? toServerClock(options.environmentId, parsedMinuteMs)
      : Number.isFinite(parsedMinuteMs)
        ? parsedMinuteMs
        : 0;
  const activity = projection !== null ? deriveActivitySnapshot(projection, nowMs) : null;
  const plans = projection !== null ? derivePlanSnapshot(projection, nowMs) : null;

  const currentActionText =
    activity !== null
      ? sanitizeLiveActionToHuman(activity.liveAction, copy)
      : (options.fallbackDescription ?? copy.stewardLiveActionWorking);

  const rawSteps = plans?.todoStatus === "provided" ? plans.steps : [];
  const subSteps: ReadonlyArray<SanitizedSubStep> = rawSteps.map((step) => ({
    id: step.id,
    label: sanitizeSubStepLabel(step.label, copy),
    stage: step.stage,
  }));
  const doneCount = subSteps.filter((step) => step.stage === "Done").length;

  return {
    subscribed: true,
    currentActionText,
    toolCount: activity?.toolCount ?? 0,
    subSteps,
    doneCount,
    totalCount: subSteps.length,
  };
}
