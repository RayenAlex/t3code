import * as FileSystem from "effect/FileSystem";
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
  "The Git panel merges the selected branch with unrelated unstaged edits",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("git merge", { "existing.txt": "base\n" });
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("branch", "topic");
    await git("switch", "topic");
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(`${project}/incoming.txt`, "from topic\n"),
      ),
    );
    await git("add", "incoming.txt");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "-m",
      "Incoming",
    );
    await git("switch", "main");
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(`${project}/existing.txt`, "keep local edit\n"),
      ),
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
    await screen.getByRole("button", "topic", { exact: true }).click();
    const history = screen.getByRole("region", "Git Log");
    const merge = history.getByRole("button", "Merge selected branch");
    await app.screenshot("merge-with-unrelated-edit");
    await expect(merge).toBeEnabled();
    await merge.click();
    await expect(history.getByRole("status")).toHaveText("Merge completed.");
    await expect(screen.getByText("existing.txt", { exact: true }).first()).toBeVisible();
    expect((await git("show", "HEAD:incoming.txt")).stdout).toBe("from topic\n");
    expect((await git("diff", "--name-only")).stdout).toBe("existing.txt\n");
  },
);
