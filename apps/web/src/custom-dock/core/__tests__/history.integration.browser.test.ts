import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import type { RunSummary } from "../../host/types";
import { createRunHistory } from "../historyDb";

it("preserves historical token and timing data while invalidating stale TPS across scopes on upgrade", async () => {
  const dbName = "t3-custom-dock-v1";
  const scopeA = {
    environmentId: EnvironmentId.make("upgrade-env-a"),
    threadId: ThreadId.make("upgrade-thread-a"),
  };
  const scopeB = {
    environmentId: EnvironmentId.make("upgrade-env-b"),
    threadId: ThreadId.make("upgrade-thread-b"),
  };
  await new Promise<void>((resolve, reject) => {
    const del = indexedDB.deleteDatabase(dbName);
    del.onsuccess = () => resolve();
    del.onerror = () => reject(del.error);
    del.onblocked = () => resolve();
  });
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      req.result
        .createObjectStore("runSummaries", { keyPath: "key" })
        .createIndex("scope", "scope");
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("runSummaries", "readwrite");
      const store = tx.objectStore("runSummaries");
      for (const [scope, id, tokens, hit] of [
        [scopeA, "legacy-run-a", 1200, 0.9],
        [scopeB, "legacy-run-b", 2400, 0.75],
      ] as const) {
        store.put({
          key: JSON.stringify([scope.environmentId, scope.threadId, id]),
          scope: JSON.stringify([scope.environmentId, scope.threadId]),
          summary: {
            runId: RunId.make(id),
            completedAt: "2026-01-01T00:01:00.000Z",
            status: "complete",
            queueMs: 250,
            elapsedMs: 12_000,
            waitingUserMs: 1000,
            toolMs: 3000,
            activeWorkMs: 8000,
            tokenUsage: {
              inputTokens: tokens,
              cachedInputTokens: Math.round(tokens * hit),
              cacheWriteInputTokens: 0,
              uncachedInputTokens: Math.round(tokens * (1 - hit)),
              outputTokens: 400,
              reasoningOutputTokens: 100,
            },
            otherUsage: [],
            isLocalCommandOnly: false,
            cacheHitRate: hit,
            turnAvgOutputTps: 10,
            activeOutputTps: 500,
          },
        });
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  const history = createRunHistory(indexedDB);
  const rowsA = await history.list(scopeA);
  const rowsB = await history.list(scopeB);
  expect(rowsA).toHaveLength(1);
  expect(rowsB).toHaveLength(1);
  expect(rowsA[0]).toMatchObject({
    runId: RunId.make("legacy-run-a"),
    elapsedMs: 12_000,
    toolMs: 3000,
    cacheHitRate: 0.9,
    tokenUsage: { inputTokens: 1200, outputTokens: 400 },
    activeOutputTps: null,
    turnAvgOutputTps: null,
  });
  expect(rowsB[0]).toMatchObject({
    runId: RunId.make("legacy-run-b"),
    elapsedMs: 12_000,
    cacheHitRate: 0.75,
    tokenUsage: { inputTokens: 2400, outputTokens: 400 },
    activeOutputTps: null,
    turnAvgOutputTps: null,
  });
});

it("reads a completed settlement from a new IndexedDB history instance", async () => {
  const scope = {
    environmentId: EnvironmentId.make("history-browser-env"),
    threadId: ThreadId.make("history-browser-thread"),
  };
  const row: RunSummary = {
    runId: RunId.make("history-browser-run"),
    completedAt: "2026-01-01T00:01:00.000Z",
    status: "complete",
    queueMs: 0,
    elapsedMs: 1000,
    waitingUserMs: 0,
    toolMs: 0,
    activeWorkMs: 1000,
    tokenUsage: null,
    otherUsage: [],
    isLocalCommandOnly: true,
    cacheHitRate: null,
    turnAvgOutputTps: null,
    activeOutputTps: null,
  };
  await createRunHistory(indexedDB).put(scope, row);
  expect(await createRunHistory(indexedDB).list(scope)).toEqual([row]);
  expect(
    await createRunHistory(indexedDB).list({
      ...scope,
      environmentId: EnvironmentId.make("other-env"),
    }),
  ).toEqual([]);
});
