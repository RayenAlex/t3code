import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });

  it("presents pin vs unpin for t3_project_memory_pin and resolves all memory tools", () => {
    expect(resolveT3McpToolPresentation("t3_project_memory_pin", { pinned: true })).toEqual({
      displayName: "Pin a project memory entry",
      logo: "t3-code",
    });
    expect(resolveT3McpToolPresentation("t3_project_memory_pin", { pinned: false })).toEqual({
      displayName: "Unpin a project memory entry",
      logo: "t3-code",
    });
    for (const tool of [
      "t3_project_memory_note_read",
      "t3_project_memory_search",
      "t3_project_memory_get",
      "t3_project_memory_note_write",
      "t3_project_memory_pin",
      "t3_project_memory_delete",
      "t3_user_memory_search",
      "t3_user_memory_get",
      "t3_user_memory_write",
      "t3_user_memory_delete",
      "t3_feedback",
    ]) {
      expect(T3_MCP_TOOL_NAMES.has(tool)).toBe(true);
      expect(resolveT3McpToolPresentation(tool)).not.toBeNull();
    }
  });
});
