import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import {
  type ParsedRemoteUrl,
  parseHostCredentialConfigFromNullList,
} from "../vcs/gitRemoteAuthClassification.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

const HOST_CONFIG_READ_TIMEOUT_MS = 5_000;

const readConfigList = Effect.fnUntraced(function* (
  scopeFlag: "--system" | "--global",
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolved = yield* resolveSpawnCommand("git", [], { env });
  const executable = resolved.shell ? "git" : resolved.command;
  const args = ["config", scopeFlag, "--includes", "--list", "-z"];

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(executable, args, {
          cwd: NodeOS.tmpdir(),
          env,
          stdin: "ignore",
          forceKillAfter: "1 second",
          ...(runsGitWithoutConsole(platform, executable, args)
            ? { detached: true, windowsHide: true }
            : {}),
        }),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.decodeText(child.stdout).pipe(Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 ? stdout : "";
    }),
  ).pipe(
    Effect.timeoutOption(HOST_CONFIG_READ_TIMEOUT_MS),
    Effect.map((opt) => (opt._tag === "Some" ? opt.value : "")),
    Effect.catchCause(() => Effect.succeed("")),
  );
});

/**
 * Reads host-level (`--system` and `--global`) credential settings from a neutral directory so
 * repository `.git/config` files cannot inject untrusted `credential.helper` commands.
 */
export const readHostCredentialConfig = Effect.fn("readHostCredentialConfig")(function* (
  targetUrl: ParsedRemoteUrl,
) {
  const hostEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const env: NodeJS.ProcessEnv = {
    ...hostEnv,
    ...unsetInheritedRepositoryEnv(hostEnv, platform),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LANGUAGE: "C",
  };

  const skipSystemConfig =
    env.GIT_CONFIG_NOSYSTEM !== undefined &&
    env.GIT_CONFIG_NOSYSTEM !== "" &&
    env.GIT_CONFIG_NOSYSTEM !== "0" &&
    env.GIT_CONFIG_NOSYSTEM.toLowerCase() !== "false";

  const [systemStdout, globalStdout] = yield* Effect.all(
    [
      skipSystemConfig ? Effect.succeed("") : readConfigList("--system", env, platform),
      readConfigList("--global", env, platform),
    ],
    { concurrency: 2 },
  );

  return parseHostCredentialConfigFromNullList(`${systemStdout}\0${globalStdout}`, targetUrl);
});
