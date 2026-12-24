import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import enCopy from "../../copy/en.json";
import zhCopy from "../../copy/zh.json";
import { stewardFailureKindLabel, type StewardFailureKind } from "./stewardDiagnostics";
import type { StewardUiScreenshot, StewardUiVisualCheckStatus } from "./stewardSchemas";

export interface StewardHandoffThreadRef {
  readonly threadId: string;
  readonly stepName?: string | null | undefined;
}

export interface StewardHandoffFailureSummary {
  readonly kind: StewardFailureKind;
  readonly stepName?: string | null | undefined;
  readonly attempts?: number | null | undefined;
  readonly threadStarted?: boolean | null | undefined;
  readonly detail?: string | null | undefined;
}

export interface StewardChatHandoffRequest {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly projectWorkspaceRoot?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly baseRef?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly commitSha?: string | null | undefined;
  readonly stopReason?: string | null | undefined;
  readonly lastFailure?: StewardHandoffFailureSummary | null | undefined;
  readonly uiVisualCheckStatus?: StewardUiVisualCheckStatus | null | undefined;
  readonly uiPageFiles?: ReadonlyArray<string> | undefined;
  readonly uiScreenshots?: ReadonlyArray<StewardUiScreenshot> | undefined;
  readonly residualRisks?: ReadonlyArray<string> | undefined;
  readonly advisoryNotes?: ReadonlyArray<string> | undefined;
  readonly relatedThreadIds?: ReadonlyArray<string> | undefined;
  readonly relatedThreads?: ReadonlyArray<StewardHandoffThreadRef> | undefined;
}

function formatHandoffFailureLine(failure: StewardHandoffFailureSummary, isZh: boolean): string {
  const copy = isZh ? zhCopy : enCopy;
  const kindLabel = stewardFailureKindLabel(failure.kind, copy);
  const stepText = failure.stepName?.trim() ?? "";
  const metaParts: Array<string> = [];
  if (failure.attempts != null && failure.attempts > 0) {
    metaParts.push(copy.stewardHandoffAttemptsPart.replace("{count}", String(failure.attempts)));
  }
  if (failure.threadStarted === false) {
    metaParts.push(copy.stewardHandoffUnstartedPart);
  }
  const detailText = failure.detail?.trim() ?? "";
  const stepSegment = stepText !== "" ? ` ${stepText}` : "";
  const metaSegment =
    metaParts.length > 0
      ? isZh
        ? `（${metaParts.join("，")}）`
        : ` (${metaParts.join(", ")})`
      : "";
  const detailSegment = detailText !== "" ? (isZh ? `：${detailText}` : `: ${detailText}`) : "";
  return `${copy.stewardHandoffLastFailurePrefix}[${kindLabel}]${stepSegment}${metaSegment}${detailSegment}`;
}

function formatRelatedThreadsText(request: StewardChatHandoffRequest): string | null {
  if (request.relatedThreads && request.relatedThreads.length > 0) {
    const formatted = request.relatedThreads
      .map((entry) => {
        const id = entry.threadId.trim();
        if (id === "") return "";
        const step = entry.stepName?.trim() ?? "";
        return step !== "" ? `${id} (${step})` : id;
      })
      .filter((entry) => entry !== "");
    if (formatted.length > 0) return formatted.join(", ");
  }
  if (request.relatedThreadIds && request.relatedThreadIds.length > 0) {
    const formatted = request.relatedThreadIds.map((id) => id.trim()).filter((id) => id !== "");
    if (formatted.length > 0) return formatted.join(", ");
  }
  return null;
}

export function buildStewardChatHandoffPrompt(
  request: StewardChatHandoffRequest,
  isZh: boolean,
): string {
  const lines: Array<string> = [];
  const relatedThreadsText = formatRelatedThreadsText(request);
  if (isZh) {
    lines.push("请接手处理以下研发大总管（Chief Steward）工作流任务：");
    lines.push(`- Workflow ID: ${request.runId}`);
    lines.push(`- Environment ID: ${request.environmentId}`);
    if (request.title.trim() !== "") lines.push(`- 任务标题: ${request.title.trim()}`);
    lines.push(`- 当前状态: ${request.status}`);
    if (request.branch) {
      lines.push(
        `- 隔离分支: ${request.baseRef ? `${request.baseRef} -> ${request.branch}` : request.branch}`,
      );
    }
    if (request.worktreePath) lines.push(`- 工作树路径: ${request.worktreePath}`);
    if (request.commitSha) lines.push(`- 最新提交: ${request.commitSha}`);
    if (request.stopReason && request.stopReason.trim() !== "") {
      lines.push(`- 停止/暂停原因: ${request.stopReason.trim()}`);
    }
    if (request.lastFailure) {
      lines.push(formatHandoffFailureLine(request.lastFailure, true));
    }
    if (relatedThreadsText !== null) {
      lines.push(`- 关联执行线程: ${relatedThreadsText}`);
    }
    if (request.uiVisualCheckStatus === "missing_screenshots") {
      const filesText =
        request.uiPageFiles && request.uiPageFiles.length > 0
          ? `（${request.uiPageFiles.slice(0, 6).join("、")}）`
          : "";
      lines.push(
        `- 页面视觉验收状态: 改动涉及前端页面${filesText}，尚未采集内置浏览器实测截图，请优先用内置浏览器打开改动页面实拍截图并核验效果。`,
      );
    } else if (request.uiScreenshots && request.uiScreenshots.length > 0) {
      lines.push(`- 内置浏览器实测截图（${request.uiScreenshots.length} 张）:`);
      for (const shot of request.uiScreenshots.slice(0, 6)) {
        lines.push(`  - ${shot.label}: ${shot.path}`);
      }
    }
    if (request.residualRisks && request.residualRisks.length > 0) {
      lines.push("- 已知风险 / 未闭环意见:");
      for (const risk of request.residualRisks.slice(0, 6)) {
        lines.push(`  - ${risk}`);
      }
    }
    if (request.advisoryNotes && request.advisoryNotes.length > 0) {
      lines.push("- 上线提醒:");
      for (const note of request.advisoryNotes.slice(0, 4)) {
        lines.push(`  - ${note}`);
      }
    }
    lines.push("");
    lines.push(
      "请先读取上述工作流与隔离工作树的最新状态（如有前端页面改动，以内置浏览器实际截图为准进行验收），并继续协助完成剩余修复、补图或合入收尾。",
    );
  } else {
    lines.push("Please take over the following Chief Steward workflow run:");
    lines.push(`- Workflow ID: ${request.runId}`);
    lines.push(`- Environment ID: ${request.environmentId}`);
    if (request.title.trim() !== "") lines.push(`- Title: ${request.title.trim()}`);
    lines.push(`- Status: ${request.status}`);
    if (request.branch) {
      lines.push(
        `- Isolated branch: ${request.baseRef ? `${request.baseRef} -> ${request.branch}` : request.branch}`,
      );
    }
    if (request.worktreePath) lines.push(`- Worktree path: ${request.worktreePath}`);
    if (request.commitSha) lines.push(`- Latest commit: ${request.commitSha}`);
    if (request.stopReason && request.stopReason.trim() !== "") {
      lines.push(`- Stop reason: ${request.stopReason.trim()}`);
    }
    if (request.lastFailure) {
      lines.push(formatHandoffFailureLine(request.lastFailure, false));
    }
    if (relatedThreadsText !== null) {
      lines.push(`- Related threads: ${relatedThreadsText}`);
    }
    if (request.uiVisualCheckStatus === "missing_screenshots") {
      const filesText =
        request.uiPageFiles && request.uiPageFiles.length > 0
          ? ` (${request.uiPageFiles.slice(0, 6).join(", ")})`
          : "";
      lines.push(
        `- UI visual check: Frontend page changes detected${filesText} without verified built-in browser screenshots. Please inspect the modified pages in the built-in browser and capture screenshots first.`,
      );
    } else if (request.uiScreenshots && request.uiScreenshots.length > 0) {
      lines.push(`- Built-in browser screenshots (${request.uiScreenshots.length}):`);
      for (const shot of request.uiScreenshots.slice(0, 6)) {
        lines.push(`  - ${shot.label}: ${shot.path}`);
      }
    }
    if (request.residualRisks && request.residualRisks.length > 0) {
      lines.push("- Residual risks / open findings:");
      for (const risk of request.residualRisks.slice(0, 6)) {
        lines.push(`  - ${risk}`);
      }
    }
    if (request.advisoryNotes && request.advisoryNotes.length > 0) {
      lines.push("- Advisory notes:");
      for (const note of request.advisoryNotes.slice(0, 4)) {
        lines.push(`  - ${note}`);
      }
    }
    lines.push("");
    lines.push(
      "Inspect the workflow context and isolated worktree above (using built-in browser screenshots as ground truth for any UI changes), then continue fixing, verifying, or wrapping up delivery.",
    );
  }
  return lines.join("\n");
}
