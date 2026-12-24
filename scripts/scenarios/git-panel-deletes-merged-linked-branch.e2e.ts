import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "The Git panel deletes a merged branch while keeping its linked worktree",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("git cleanup");
    await runPromise(
      run("git", ["worktree", "add", "-b", "cleanup/topic", "../linked-checkout"], {
        cwd: project,
      }),
    );
    const thread = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const shell = yield* client["orchestration.subscribeShell"]({}).pipe(
          Stream.filter((event) => event.kind === "snapshot"),
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
        );
        const projectId = shell?.snapshot.projects.find(
          ({ workspaceRoot }) => workspaceRoot === project,
        )?.id;
        if (!projectId) throw new Error("Could not find the Git panel project");
        const random = yield* SecureRandom.SecureRandom;
        const threadId = ThreadId.make(yield* random.uuidV4());
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make(yield* random.uuidV4()),
          threadId,
          projectId,
          title: "Clean up a branch",
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return { threadId };
      }).pipe(Effect.provide(NodeCrypto.layer), Effect.scoped),
    );
    await browser.setViewport({ width: 1800, height: 1000 });
    await t3.open(thread);

    await screen.getByRole("button", "Open Git commit panel").click();
    const branch = screen.getByRole("button", "cleanup/topic", { exact: true });
    await branch.click();
    await app.screenshot("merged-linked-branch");
    const deleteBranch = screen.getByRole("button", "Delete branch");
    await expect(deleteBranch).toBeEnabled();
    await deleteBranch.click();
    await expect(screen.getByText(/linked-checkout will stay at its current commit/)).toBeVisible();
    await screen.getByRole("button", "Confirm deletion").click();

    await expect(screen.getByText("Local branch deleted.")).toBeVisible();
    await expect(branch).toHaveCount(0);
    await expect(screen.getByText("Detached HEAD", { exact: true })).toBeVisible();
    await app.screenshot("linked-worktree-after-deletion");
  },
);
