import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandAvailability,
  PosixProbeTimeoutError,
  WindowsShellEnvironment,
} from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { fixPath, PosixAccountShell, PosixShellProbe, refreshWindowsPath } from "./os-jank.ts";

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps the event loop free while the login shell runs",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const node = yield* HostProcess.ExecutablePath;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => NodeNet.createServer((socket) => socket.end("answer"))),
        (server) => Effect.sync(() => server.close()),
      );
      yield* Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const { port } = server.address() as NodeNet.AddressInfo;
      const shell = `${directory}/login-shell`;
      // The shell finishes only after this process answers it, which a blocking probe prevents.
      yield* fileSystem.writeFileString(
        shell,
        `#!/bin/sh
"${node}" -e 'require("node:net").connect(${port}, "127.0.0.1").resume()' || exit 1
PATH="/opt/tools/bin:$PATH"
export PATH
eval "$2"
`,
        { mode: 0o755 },
      );
      const env: NodeJS.ProcessEnv = { HOME: "/home/user", SHELL: shell, PATH: "/usr/bin" };

      yield* fixPath().pipe(Effect.provideService(HostProcess.Environment, env));

      assert.equal(env.PATH?.split(":")[0], "/opt/tools/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.gen(function* () {
    let calls = 0;
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbe, () => {
        calls += 1;
        return Effect.succeed(
          "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n",
        );
      }),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(calls, 1);
    assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
  }),
);

// The inherited PATH already holds the absolute fallback dirs, so each case only
// depends on whether the fixture HOME has ~/.local/bin, not on this host.
it.effect("falls back to existing CLI dirs when probes return no PATH", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cases = [
      {
        localBin: true,
        inherited: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:/usr/bin`,
        probe: "",
        expected: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:${home}/.local/bin`,
      },
      {
        localBin: false,
        inherited: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        probe: "",
        expected: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
      },
      {
        localBin: true,
        inherited: () => "/usr/bin",
        probe: "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n",
        expected: () => "/opt/tools/bin:/usr/bin",
      },
    ];

    for (const testCase of cases) {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      if (testCase.localBin) {
        yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
      }
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        SHELL: "/bin/zsh",
        PATH: testCase.inherited(home),
      };

      yield* fixPath().pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(PosixShellProbe, () => Effect.succeed(testCase.probe)),
      );

      assert.equal(env.PATH, testCase.expected(home));
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits longer for a login shell that times out at startup", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbe, (file, _args, timeout) =>
        // This profile takes 8 seconds while the machine is under load.
        Duration.toSeconds(timeout) < 8
          ? Effect.fail(new PosixProbeTimeoutError({ file }))
          : Effect.succeed("__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n"),
      ),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
  }),
);

it.effect("waits longer for only one hung login shell", () =>
  Effect.gen(function* () {
    const timeouts: Array<number> = [];
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbe, (file, _args, timeout) =>
        Effect.sync(() => {
          timeouts.push(Duration.toMillis(timeout));
        }).pipe(Effect.andThen(Effect.fail(new PosixProbeTimeoutError({ file })))),
      ),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(timeouts.filter((timeout) => timeout > 5_000).length, 1);
  }),
);

it.effect("keeps mise's PATH record with the login shell PATH", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbe, () =>
        Effect.succeed(
          [
            "__T3CODE_ENV_PATH_START__",
            "/home/me/.local/bin:/mise/installs/claude/latest:/mise/shims",
            "__T3CODE_ENV_PATH_END__",
            "__T3CODE_ENV___MISE_DIFF_START__",
            "mise-diff",
            "__T3CODE_ENV___MISE_DIFF_END__",
          ].join("\n"),
        ),
      ),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(env.__MISE_DIFF, "mise-diff");
  }),
);

it.effect(
  "hydrates missing JAVA_HOME and feature flags from the login shell and keeps explicit ones",
  () =>
    Effect.gen(function* () {
      const missing: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
      const explicit: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        JAVA_HOME: "/custom/jdk",
        T3CODE_FEATURE_FLAGS: "",
      };

      for (const env of [missing, explicit]) {
        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(PosixShellProbe, () =>
            Effect.succeed(
              [
                "__T3CODE_ENV_PATH_START__",
                "/opt/homebrew/bin",
                "__T3CODE_ENV_PATH_END__",
                "__T3CODE_ENV_JAVA_HOME_START__",
                "/opt/homebrew/opt/openjdk@17",
                "__T3CODE_ENV_JAVA_HOME_END__",
                "__T3CODE_ENV_T3CODE_FEATURE_FLAGS_START__",
                "tanstack_source",
                "__T3CODE_ENV_T3CODE_FEATURE_FLAGS_END__",
              ].join("\n"),
            ),
          ),
          Effect.provide(NodeServices.layer),
        );
      }

      assert.equal(missing.JAVA_HOME, "/opt/homebrew/opt/openjdk@17");
      assert.equal(explicit.JAVA_HOME, "/custom/jdk");
      assert.equal(missing.T3CODE_FEATURE_FLAGS, "tanstack_source");
      assert.equal(explicit.T3CODE_FEATURE_FLAGS, "");
    }),
);

it.effect(
  "hydrates missing HTTP/HTTPS/NO_PROXY variables from the login shell without overriding explicit ones",
  () =>
    Effect.gen(function* () {
      const missing: NodeJS.ProcessEnv = { SHELL: "/usr/bin/zsh", PATH: "/usr/bin" };
      const explicitLower: NodeJS.ProcessEnv = {
        SHELL: "/usr/bin/zsh",
        PATH: "/usr/bin",
        https_proxy: "http://127.0.0.1:9000",
      };

      for (const env of [missing, explicitLower]) {
        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(PosixShellProbe, () =>
            Effect.succeed(
              [
                "__T3CODE_ENV_PATH_START__",
                "/usr/local/bin",
                "__T3CODE_ENV_PATH_END__",
                "__T3CODE_ENV_HTTP_PROXY_START__",
                "http://127.0.0.1:7893",
                "__T3CODE_ENV_HTTP_PROXY_END__",
                "__T3CODE_ENV_HTTPS_PROXY_START__",
                "http://127.0.0.1:7893",
                "__T3CODE_ENV_HTTPS_PROXY_END__",
                "__T3CODE_ENV_https_proxy_START__",
                "http://127.0.0.1:7893",
                "__T3CODE_ENV_https_proxy_END__",
                "__T3CODE_ENV_NO_PROXY_START__",
                "localhost,127.0.0.1,192.168.100.100",
                "__T3CODE_ENV_NO_PROXY_END__",
              ].join("\n"),
            ),
          ),
          Effect.provide(NodeServices.layer),
        );
      }

      assert.equal(missing.HTTP_PROXY, "http://127.0.0.1:7893");
      assert.equal(missing.HTTPS_PROXY, "http://127.0.0.1:7893");
      assert.equal(missing.https_proxy, "http://127.0.0.1:7893");
      assert.equal(missing.NO_PROXY, "localhost,127.0.0.1,192.168.100.100");
      assert.equal(explicitLower.https_proxy, "http://127.0.0.1:9000");
      assert.equal(explicitLower.HTTPS_PROXY, undefined);
    }),
);

// WSL launches the server without SHELL; terminals must still open the account's shell.
it.effect("fills a missing SHELL from the account shell but keeps an explicit one", () =>
  Effect.gen(function* () {
    const missing: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const explicit: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };
    const probedShells: string[] = [];

    for (const env of [missing, explicit]) {
      yield* fixPath().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(PosixAccountShell, () => "/bin/zsh"),
        Effect.provideService(PosixShellProbe, (file) => {
          probedShells.push(file);
          return Effect.succeed(
            "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n",
          );
        }),
        Effect.provide(NodeServices.layer),
      );
    }

    assert.equal(missing.SHELL, "/bin/zsh");
    assert.equal(explicit.SHELL, "/bin/bash");
    assert.deepEqual(probedShells, ["/bin/zsh", "/bin/bash"]);
  }),
);

it.effect("leaves SHELL unset when the account shell is a disabled login", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixAccountShell, () => "/usr/sbin/nologin"),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(env.SHELL, undefined);
  }),
);

it.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, () => Effect.succeed(true)),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(env, { PATH: "C:\\Tools;C:\\Windows" });
  }),
);

it.effect("adds a directory an installer wrote to the registry after launch", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Tools;C:\\Windows" };
    const installed = "C:\\Users\\me\\AppData\\Local\\cursor-agent";

    yield* refreshWindowsPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () =>
        Effect.succeed({ PATH: `C:\\Windows;${installed}` }),
      ),
    );

    assert.deepEqual(env, { PATH: `C:\\Tools;C:\\Windows;${installed}` });
  }),
);
