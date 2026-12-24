import { describe, expect, it } from "@effect/vitest";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { GitPanelApplyInput, GitPanelApplyResult } from "@t3tools/contracts/gitCommitPanel";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createGitEnvironmentAtoms } from "./git.ts";
import { vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";

const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
      permissions: [AuthSourceControlWriteScope],
    }),
  ),
);

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("git-panel-env-1"),
  label: "Git panel test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const INDEX_VERSION = "a".repeat(64);
const COMMIT_OID = "b".repeat(40);

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function makeCacheStore(
  overrides: Partial<Persistence.EnvironmentCacheStore["Service"]> = {},
): Persistence.EnvironmentCacheStore["Service"] {
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    saveThreadIfNewer: () => Effect.succeed(true),
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
    ...overrides,
  });
}

describe("createGitEnvironmentAtoms.panelApply", () => {
  it.effect(
    "invalidates cached VCS refs for all ref-mutating actions and skips stage/unstage",
    () =>
      Effect.gen(function* () {
        const client = {
          [WS_METHODS.gitPanelApply]: (input: GitPanelApplyInput) =>
            Effect.succeed<GitPanelApplyResult>({
              path: input.worktreePath ?? input.cwd,
              outcome: "updated",
            }),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const clears = yield* Ref.make(0);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(
              Persistence.EnvironmentCacheStore,
              makeCacheStore({
                clearVcsRefs: () => Ref.update(clears, (count) => count + 1),
              }),
            ),
          ),
        );
        const atoms = createGitEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );

        const initialRevision = registry.get(vcsRefsCacheStateAtom(TARGET)).revision;

        const nonMutating: ReadonlyArray<GitPanelApplyInput["action"]> = [
          { kind: "stage", paths: ["src/a.ts"] },
          { kind: "unstage", paths: ["src/a.ts"] },
        ];
        for (const action of nonMutating) {
          const exit = yield* Effect.exit(
            atoms.panelApply.run(registry, {
              environmentId: TARGET.environmentId,
              input: { cwd: "/repo", indexVersion: INDEX_VERSION, action },
            }),
          );
          expect(Exit.isSuccess(exit)).toBe(true);
        }
        expect(yield* Ref.get(clears)).toBe(0);
        expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(initialRevision);

        const refMutating: ReadonlyArray<GitPanelApplyInput["action"]> = [
          { kind: "commit", message: "feat: test" },
          { kind: "merge", ref: "refs/heads/feature", target: COMMIT_OID },
          { kind: "abortMerge" },
          { kind: "fetchBranch", ref: "refs/remotes/origin/main" },
          { kind: "push" },
          { kind: "deleteBranch", ref: "refs/heads/old", target: COMMIT_OID },
        ];
        let expectedClears = 0;
        for (const action of refMutating) {
          const exit = yield* Effect.exit(
            atoms.panelApply.run(registry, {
              environmentId: TARGET.environmentId,
              input: {
                cwd: "/repo",
                worktreePath: "/repo/.worktrees/wt-1",
                indexVersion: INDEX_VERSION,
                action,
              },
            }),
          );
          expect(Exit.isSuccess(exit)).toBe(true);
          expectedClears += 1;
          expect(yield* Ref.get(clears)).toBe(expectedClears);
          expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(
            initialRevision + expectedClears,
          );
        }
      }),
  );
});
