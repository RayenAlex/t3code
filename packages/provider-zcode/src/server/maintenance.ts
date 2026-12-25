import * as HostProcess from "@t3tools/shared/HostProcess";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import {
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
  type ProviderMaintenanceResolverServices,
} from "@t3tools/provider-core/server/maintenanceResolver";

import { isZcodeNodeScriptPath, ZCODE_DRIVER_KIND } from "./acpSupport.ts";

export const ZCODE_NPM_PACKAGE_NAME = "zcode-acp-server";

const PACKAGE_SEGMENT = `/node_modules/${ZCODE_NPM_PACKAGE_NAME}/`;
const DEDICATED_PREFIX_NAME = /^zcode-acp(?:-\d+\.\d+\.\d+(?:[-+][\w.-]+)?)?$/;
const FOREIGN_OWNER_PREFIX = /\/(?:nix\/store|cellar|caskroom)\//i;
const WINDOWS_NPM_SHIM = /\.(?:cmd|bat|exe)$/i;
const BIN_SHIM_PATTERN = /^(.*)\/node_modules\/\.bin\/zcode-acp-server(?:\.(?:cmd|bat|ps1|exe))?$/i;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NPM_VIEW_TIMEOUT_MS = 30_000;
const NPM_VIEW_MAX_BYTES = 64 * 1024;
const NPM_KILL_FORCE_AFTER = Duration.seconds(1);

const StringRecord = Schema.Record(Schema.String, Schema.String);
const decodePrefixManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies: Schema.optional(StringRecord),
      devDependencies: Schema.optional(StringRecord),
      peerDependencies: Schema.optional(StringRecord),
    }),
  ),
);
const decodePackageManifestName = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.optional(Schema.String) })),
);
const decodeVersionJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

const stripTrailingSeparators = (value: string): string => value.replace(/[\\/]+$/, "");

const isAbsoluteCommandPath = (value: string, platform: NodeJS.Platform): boolean => {
  const normalized = value.replaceAll("\\", "/");
  return platform === "win32"
    ? /^[a-z]:\//i.test(normalized) || normalized.startsWith("//")
    : normalized.startsWith("/");
};

const isRelativeBridgePath = (binaryPath: string, platform: NodeJS.Platform): boolean => {
  const trimmed = binaryPath.trim();
  if (isAbsoluteCommandPath(trimmed, platform)) return false;
  return /[\\/]/.test(trimmed) || isZcodeNodeScriptPath(trimmed);
};

const localPrefixFromPackagePath = (filePath: string, platform: NodeJS.Platform): string | null => {
  const normalized = filePath.replaceAll("\\", "/");
  const index = normalized.toLowerCase().indexOf(PACKAGE_SEGMENT);
  if (index <= 0) return null;
  const prefix = stripTrailingSeparators(filePath.slice(0, index));
  const normalizedPrefix = prefix.replaceAll("\\", "/").toLowerCase();
  if (normalizedPrefix.includes("/node_modules/") || !isAbsoluteCommandPath(prefix, platform)) {
    return null;
  }
  return prefix;
};

const localPrefixFromBinShimPath = (filePath: string): string | null => {
  const normalized = filePath.replaceAll("\\", "/");
  const base = BIN_SHIM_PATTERN.exec(normalized)?.[1];
  if (!base || base.toLowerCase().includes("/node_modules/")) return null;
  const prefix = stripTrailingSeparators(filePath.slice(0, base.length));
  return isAbsoluteCommandPath(prefix, "win32") ? prefix : null;
};

const candidatePrefixes = (
  context: ProviderMaintenanceResolutionContext,
): ReadonlyArray<string> => {
  const fromReal = localPrefixFromPackagePath(context.realCommandPath, context.platform);
  if (context.platform !== "win32") return fromReal ? [fromReal] : [];
  if (fromReal) return [fromReal];
  if (context.realCommandPath !== context.resolvedCommandPath) return [];
  const fromShim = localPrefixFromBinShimPath(context.resolvedCommandPath);
  return fromShim ? [fromShim] : [];
};

const hasOnlyBridgeDependency = Effect.fn("ZcodeMaintenance.hasOnlyBridgeDependency")(function* (
  fs: FileSystem.FileSystem,
  manifestPath: string,
) {
  const raw = yield* fs.readFileString(manifestPath).pipe(Effect.orElseSucceed(() => null));
  if (raw === null) {
    return yield* fs.exists(manifestPath).pipe(
      Effect.orElseSucceed(() => true),
      Effect.map((exists) => !exists),
    );
  }
  const decoded = Option.getOrUndefined(decodePrefixManifest(raw));
  if (!decoded) return false;
  const dependencies = Object.keys(decoded.dependencies ?? {});
  const devDependencies = Object.keys(decoded.devDependencies ?? {});
  const peerDependencies = Object.keys(decoded.peerDependencies ?? {});
  return (
    dependencies.every((name) => name === ZCODE_NPM_PACKAGE_NAME) &&
    devDependencies.length === 0 &&
    peerDependencies.length === 0
  );
});

const lookupLocalPrefixLatestVersion = Effect.fn("ZcodeMaintenance.lookupLocalPrefixLatest")(
  function* (prefix: string, env: NodeJS.ProcessEnv) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const probeEnv = { ...stripAppImageRuntimeEnv(yield* HostProcess.Environment), ...env };
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveSpawnCommand(
        "npm",
        ["view", `${ZCODE_NPM_PACKAGE_NAME}@latest`, "version", "--json", "--global=false"],
        { env: probeEnv, extendEnv: true },
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env: probeEnv,
          cwd: prefix,
          extendEnv: true,
          shell: resolved.shell,
          stdin: "ignore",
          forceKillAfter: NPM_KILL_FORCE_AFTER,
        }),
      );
      yield* Effect.addFinalizer(() =>
        child.kill({ forceKillAfter: NPM_KILL_FORCE_AFTER }).pipe(Effect.ignore),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: NPM_VIEW_MAX_BYTES }),
          child.exitCode,
          Stream.runDrain(child.stderr),
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0 || stdout.truncated) return null;
      const parsed = Option.getOrUndefined(decodeVersionJson(stdout.text.trim()))?.trim();
      return parsed && SEMVER_PATTERN.test(parsed) ? parsed : null;
    });
    return yield* collect.pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(NPM_VIEW_TIMEOUT_MS)),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
  },
);

const resolveLocalPrefixMaintenance = Effect.fn("ZcodeMaintenance.resolveLocalPrefix")(function* (
  context: ProviderMaintenanceResolutionContext,
): Effect.fn.Return<
  ProviderMaintenanceCapabilities | null,
  never,
  ProviderMaintenanceResolverServices
> {
  if (isRelativeBridgePath(context.binaryPath, context.platform)) return null;

  const npmPath = yield* resolveCommandPath("npm", { env: context.env });
  if (!npmPath) return null;
  const normalizedNpm = normalizeCommandPath(npmPath);
  if (
    context.platform !== "win32" &&
    (normalizedNpm.startsWith("/mnt/") || WINDOWS_NPM_SHIM.test(normalizedNpm))
  ) {
    return null;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const candidate of candidatePrefixes(context)) {
    const prefix = stripTrailingSeparators(candidate);
    if (!DEDICATED_PREFIX_NAME.test(path.basename(prefix))) continue;
    if (FOREIGN_OWNER_PREFIX.test(`${normalizeCommandPath(prefix)}/`)) continue;

    const packageDir = path.join(prefix, "node_modules", ...ZCODE_NPM_PACKAGE_NAME.split("/"));
    const isLinked = yield* fs.readLink(packageDir).pipe(Effect.option, Effect.map(Option.isSome));
    if (isLinked) continue;
    const manifestRaw = yield* fs
      .readFileString(path.join(packageDir, "package.json"))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (manifestRaw === undefined) continue;
    if (
      Option.getOrUndefined(decodePackageManifestName(manifestRaw))?.name !== ZCODE_NPM_PACKAGE_NAME
    ) {
      continue;
    }
    if (!(yield* hasOnlyBridgeDependency(fs, path.join(prefix, "package.json")))) continue;

    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    return {
      ...makeProviderMaintenanceCapabilities({
        provider: ZCODE_DRIVER_KIND,
        packageName: ZCODE_NPM_PACKAGE_NAME,
        updateExecutable: "npm",
        updateArgs: [
          "install",
          "--global=false",
          "--prefix",
          prefix,
          `--allow-scripts=${ZCODE_NPM_PACKAGE_NAME}`,
          `${ZCODE_NPM_PACKAGE_NAME}@latest`,
        ],
        updateLockKey: `npm-global:${normalizeCommandPath(prefix)}`,
        platform: context.platform,
        env: context.env,
      }),
      latestVersion: null,
      lookupLatestVersion: lookupLocalPrefixLatestVersion(prefix, context.env).pipe(
        Effect.provideContext(services),
      ),
    };
  }
  return null;
});

const packageManaged = makePackageManagedProviderMaintenanceResolver({
  provider: ZCODE_DRIVER_KIND,
  npmPackageName: ZCODE_NPM_PACKAGE_NAME,
  nativeUpdate: null,
});

export const ZcodeMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: Effect.fn("ZcodeMaintenance.resolve")(function* (context) {
    const standard = yield* packageManaged.resolve(context);
    if (context === null || standard.update !== null || standard.managedUpdate !== undefined) {
      return standard;
    }
    return (yield* resolveLocalPrefixMaintenance(context)) ?? standard;
  }),
};

export const resolveZcodeMaintenanceCapabilitiesEffect = Effect.fn(
  "ZcodeMaintenance.resolveCapabilities",
)(function* (options: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly npmCacheDir?: string;
}) {
  const standard = yield* resolveProviderMaintenanceCapabilitiesEffect(ZcodeMaintenanceResolver, {
    binaryPath: options.binaryPath,
    env: options.env,
    ...(options.npmCacheDir ? { npmCacheDir: options.npmCacheDir } : {}),
  });

  const binaryPath = options.binaryPath.trim();
  const platform = yield* HostProcess.Platform;
  if (isRelativeBridgePath(binaryPath, platform)) {
    return { ...standard, update: null };
  }
  if (standard.update !== null || standard.managedUpdate !== undefined) {
    return standard;
  }
  if (!isZcodeNodeScriptPath(binaryPath) || !isAbsoluteCommandPath(binaryPath, platform)) {
    return standard;
  }

  const fs = yield* FileSystem.FileSystem;
  const realPath = yield* fs.realPath(binaryPath).pipe(Effect.orElseSucceed(() => null));
  if (!realPath) return standard;
  const stat = yield* fs.stat(realPath).pipe(Effect.orElseSucceed(() => null));
  if (stat?.type !== "File") return standard;

  const fallback = yield* ZcodeMaintenanceResolver.resolve({
    binaryPath,
    resolvedCommandPath: realPath,
    realCommandPath: realPath,
    env: options.env,
    platform,
  });
  if (fallback.update === null) return standard;
  const commandPath = standard.commandPath ?? fallback.commandPath;
  return commandPath !== undefined ? { ...fallback, commandPath } : fallback;
});
