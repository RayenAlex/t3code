import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "The Git sidebar summary shows real worktree changes and opens the workbench",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const branch = "feature/a-long-branch-name-for-the-sidebar";
    const project = await t3.project("Git sidebar", { "readme.txt": "kept\nold\n" });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* run("git", ["switch", "-c", branch], { cwd: project });
        yield* fs.writeFileString(`${project}/readme.txt`, "kept\nnew\nadded\n");
      }),
    );
    const thread = await t3.thread({ project, title: "Git summary", messages: ["Start"] });
    await browser.setViewport({ width: 1760, height: 900 });
    await t3.open(thread);

    const footer = screen.getByRole("button", "Open Git commit panel", { exact: true });
    await footer.waitFor();
    const summary = screen.getByRole("button", /feature\/.*1 Changed files/);
    await expect(summary).toHaveText(/\+2.*-1/);
    await app.screenshot("git-sidebar");

    const workbench = screen.getByRole("dialog", "Git commit panel");
    await summary.tap();
    await expect(workbench).toBeVisible();
    await browser.keyboard.press("Escape");
    await workbench.waitFor({ state: "detached" });
    await footer.tap();
    await expect(workbench).toBeVisible();
  },
);
