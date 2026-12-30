import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { filterHomeThreads, partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

describe("threadList re-exports", () => {
  it("re-exports filterHomeThreads with overlapping recent counts", () => {
    const nowMs = Date.parse("2026-04-10T12:00:00.000Z");
    const source: Partial<EnvironmentThreadShell["source"]> = { pendingRuntimeRequest: null };
    const makeHomeShell = (overrides: Partial<EnvironmentThreadShell>): EnvironmentThreadShell =>
      ({
        ...shell("base", null),
        latestRun: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingBackgroundTasks: [],
        source: source as EnvironmentThreadShell["source"],
        ...overrides,
      }) as EnvironmentThreadShell;
    const working = makeHomeShell({
      id: ThreadId.make("w"),
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: null,
        lastError: null,
        updatedAt: "2026-04-10T11:00:00.000Z",
      },
    });
    const oldReady = makeHomeShell({
      id: ThreadId.make("old"),
      updatedAt: "2026-04-01T00:00:00.000Z",
      createdAt: "2026-04-01T00:00:00.000Z",
      runtime: null,
    });
    const result = filterHomeThreads([working, oldReady], "working", nowMs);
    expect(result.threads.map((thread) => thread.id)).toEqual(["w"]);
    expect(result.counts).toEqual({ all: 2, working: 1, waiting: 0, recent: 1 });
  });
});
