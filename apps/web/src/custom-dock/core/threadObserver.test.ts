import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { threadWithHistory } from "../../../test/fakeEnvironment";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { deriveTurnOutputProgress } from "./threadObserver";

it("sums measured decode across root attempts while ignoring subagent and unmeasured tool reports", () => {
  const base = makeThreadProjectionFixture();
  const at = DateTime.makeUnsafe;
  const nodeId = NodeId.make("root-decode-node");
  const providerThreadId = ProviderThreadId.make("root-decode-thread");
  const makeTurn = (
    ordinal: number,
    startedAtMs: number,
    reportedAtMs: number,
    liveDecode?: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>["liveDecode"],
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(`root-decode-turn-${ordinal}`),
    providerThreadId,
    nodeId,
    runAttemptId: RunAttemptId.make(`root-decode-attempt-${ordinal}`),
    nativeTurnRef: null,
    ordinal,
    status: "running",
    startedAt: at(startedAtMs),
    completedAt: null,
    tokenUsage: {
      usedTokens: 4000,
      outputTokens: 3000,
      updatedAt: DateTime.formatIso(at(reportedAtMs)),
      ...(liveDecode === undefined ? {} : { liveDecode }),
    },
  });
  const first = {
    ...makeTurn(1, 1000, 12_000, { outputTokens: 600, decodeMs: 3000 }),
    status: "completed" as const,
    completedAt: at(12_000),
  };
  const second = makeTurn(2, 13_000, 18_000, { outputTokens: 200, decodeMs: 2000 });
  const toolOnly = makeTurn(3, 18_000, 19_000);
  const child = {
    ...makeTurn(4, 3000, 20_000, { outputTokens: 1000, decodeMs: 500 }),
    runAttemptId: null,
  };
  const run = {
    ...threadWithHistory("root-decode", 1).runs[0]!,
    status: "running" as const,
    startedAt: at(1000),
    completedAt: null,
    rootNodeId: nodeId,
    providerThreadId,
  };
  const attempts = [first, second, toolOnly].map((turn) => ({
    id: turn.runAttemptId!,
    runId: run.id,
    rootNodeId: nodeId,
    providerInstanceId: run.providerInstanceId,
    providerThreadId,
    providerTurnId: turn.id,
    attemptOrdinal: turn.ordinal,
    reason: "initial" as const,
    status: turn.status,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
  }));
  expect(
    deriveTurnOutputProgress(
      { ...base, runs: [run], attempts, providerTurns: [first, second, toolOnly, child] },
      run,
    ),
  ).toEqual({
    outputTokens: 800,
    activeMs: 5000,
    startedAtMs: 1000,
    reportedAtMs: 18_000,
    measuredDecode: true,
  });
});
