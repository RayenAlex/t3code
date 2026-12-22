// oxlint-disable-next-line effecttsgo/node-builtin-import -- Windows system proxy lookup runs reg.exe without requiring Effect services.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"] as const;
const WINDOWS_PROXY_REGISTRY_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const WINDOWS_PROXY_CACHE_TTL_MS = 30_000;

interface WindowsSystemProxyCacheEntry {
  readonly expiresAt: number;
  readonly value: HttpProxySettings | undefined;
}

let windowsSystemProxyCache: WindowsSystemProxyCacheEntry | undefined;
let windowsSystemProxyInFlight: Promise<HttpProxySettings | undefined> | undefined;

export function clearWindowsSystemProxyCache(): void {
  windowsSystemProxyCache = undefined;
  windowsSystemProxyInFlight = undefined;
}

export interface HttpProxySettings {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly noProxy?: string;
}

function parseHttpProxyUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function buildNoProxy(value: string | undefined): string {
  const entries = (value ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const existing = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY) {
    if (!existing.has(host)) entries.push(host);
  }
  return entries.join(",");
}

function nonEmptyEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveEnvHttpProxy(
  env: NodeJS.ProcessEnv = process.env,
): HttpProxySettings | undefined {
  if (env.NODE_USE_ENV_PROXY?.trim() === "0") return undefined;
  const httpProxy = parseHttpProxyUrl(env.http_proxy) ?? parseHttpProxyUrl(env.HTTP_PROXY);
  const httpsProxy = parseHttpProxyUrl(env.https_proxy) ?? parseHttpProxyUrl(env.HTTPS_PROXY);
  if (!httpProxy && !httpsProxy) return undefined;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    noProxy: buildNoProxy(nonEmptyEnvValue(env.no_proxy) ?? nonEmptyEnvValue(env.NO_PROXY)),
  };
}

function normalizeWindowsProxyHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return parseHttpProxyUrl(withScheme);
}

export function parseWindowsSystemProxy(registryOutput: string): HttpProxySettings | undefined {
  let enabled = false;
  let proxyServer: string | undefined;
  let proxyOverride: string | undefined;
  for (const line of registryOutput.split(/\r?\n/)) {
    const match = line.match(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s+(.*)$/i);
    if (!match) continue;
    const key = match[1]?.toLowerCase();
    const rawValue = match[2]?.trim() ?? "";
    if (key === "proxyenable") {
      enabled = rawValue === "0x1" || rawValue === "1";
    } else if (key === "proxyserver") {
      proxyServer = rawValue;
    } else if (key === "proxyoverride") {
      proxyOverride = rawValue;
    }
  }
  if (!enabled || !proxyServer) return undefined;

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  if (proxyServer.includes("=")) {
    for (const part of proxyServer.split(";")) {
      const separator = part.indexOf("=");
      if (separator === -1) continue;
      const scheme = part.slice(0, separator).trim().toLowerCase();
      const target = normalizeWindowsProxyHost(part.slice(separator + 1));
      if (!target) continue;
      if (scheme === "http") httpProxy = target;
      else if (scheme === "https") httpsProxy = target;
    }
  } else {
    const target = normalizeWindowsProxyHost(proxyServer);
    if (target) {
      httpProxy = target;
      httpsProxy = target;
    }
  }
  if (!httpProxy && !httpsProxy) return undefined;

  const overrides = (proxyOverride ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.toLowerCase() !== "<local>")
    .join(",");
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    noProxy: buildNoProxy(overrides),
  };
}

function queryWindowsProxyRegistry(): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      NodeChildProcess.execFile(
        "reg.exe",
        ["query", WINDOWS_PROXY_REGISTRY_KEY],
        { encoding: "utf8", timeout: 2_000, windowsHide: true },
        (error, stdout) => {
          resolve(error ? undefined : stdout);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

export function readWindowsSystemProxy(
  platform: NodeJS.Platform,
  options?: {
    readonly now?: () => number;
    readonly queryRegistry?: () => Promise<string | undefined>;
  },
): Promise<HttpProxySettings | undefined> {
  if (platform !== "win32") return Promise.resolve(undefined);
  const now = options?.now ?? Date.now;
  if (windowsSystemProxyCache && now() < windowsSystemProxyCache.expiresAt) {
    return Promise.resolve(windowsSystemProxyCache.value);
  }
  if (windowsSystemProxyInFlight) {
    return windowsSystemProxyInFlight;
  }
  const queryRegistry = options?.queryRegistry ?? queryWindowsProxyRegistry;
  const pending = queryRegistry()
    .then((stdout) => (stdout === undefined ? undefined : parseWindowsSystemProxy(stdout)))
    .catch(() => undefined)
    .then((value) => {
      if (windowsSystemProxyInFlight === pending) {
        windowsSystemProxyCache = {
          expiresAt: now() + WINDOWS_PROXY_CACHE_TTL_MS,
          value,
        };
        windowsSystemProxyInFlight = undefined;
      }
      return value;
    });
  windowsSystemProxyInFlight = pending;
  return pending;
}

function makeHttp1EnvProxyAgent(
  undici: typeof Undici,
  proxy?: HttpProxySettings,
): Undici.Dispatcher {
  return new undici.EnvHttpProxyAgent({
    ...(proxy
      ? {
          httpProxy: proxy.httpProxy ?? "",
          httpsProxy: proxy.httpsProxy ?? "",
          noProxy: buildNoProxy(proxy.noProxy),
        }
      : {}),
    allowH2: false,
    clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
  });
}

function createHttp1ProxyDispatcher(proxy: HttpProxySettings): Undici.Dispatcher {
  const undici = requireUndici("undici") as typeof Undici;
  return makeHttp1EnvProxyAgent(undici, proxy);
}

export function makeProxyFetch(proxy: HttpProxySettings): {
  readonly fetch: typeof globalThis.fetch;
  readonly close: () => Promise<void>;
} {
  const undici = requireUndici("undici") as typeof Undici;
  const dispatcher = createHttp1ProxyDispatcher(proxy);
  const proxyFetch = ((
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) =>
    undici.fetch(input as Parameters<typeof undici.fetch>[0], {
      ...(init as Parameters<typeof undici.fetch>[1]),
      dispatcher,
    })) as unknown as typeof globalThis.fetch;
  return {
    fetch: proxyFetch,
    close: () => dispatcher.close().catch(() => undefined),
  };
}

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * when fetch does. `connect` reaches only connections made from here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.EnvHttpProxyAgent.Options, "connect" | "proxyTls" | "requestTls"> = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
): Undici.Dispatcher {
  return proxy === undefined
    ? new undici.Agent({ ...options, allowH2: false })
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...options,
        allowH2: false,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) =>
          new undici.Pool(origin, { allowH2: false, connect: options.proxyTls ?? {} }),
      });
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  undici.setGlobalDispatcher(makeHttp1Dispatcher(undici));
}

interface ActiveOutboundDispatcher {
  readonly kind: "proxy" | "direct" | "builtin-env-proxy";
  readonly fingerprint: string;
  readonly dispatcher: Undici.Dispatcher;
}

let activeOutboundDispatcher: ActiveOutboundDispatcher | undefined;

function proxyConfigFingerprint(proxy: HttpProxySettings): string {
  return JSON.stringify([proxy.httpProxy ?? "", proxy.httpsProxy ?? "", proxy.noProxy ?? ""]);
}

function closeDispatcherSafely(dispatcher: Undici.Dispatcher | undefined): void {
  if (!dispatcher) return;
  void dispatcher.close().catch(() => undefined);
}

export function configureOutboundFetch(env: NodeJS.ProcessEnv = process.env): void {
  const undici = requireUndici("undici") as typeof Undici;
  const proxy = resolveEnvHttpProxy(env);
  const current = undici.getGlobalDispatcher();
  const previousManaged =
    activeOutboundDispatcher && current === activeOutboundDispatcher.dispatcher
      ? activeOutboundDispatcher
      : undefined;

  if (proxy) {
    const fingerprint = proxyConfigFingerprint(proxy);
    if (previousManaged?.kind === "proxy" && previousManaged.fingerprint === fingerprint) {
      return;
    }
    const nextDispatcher = createHttp1ProxyDispatcher(proxy);
    undici.setGlobalDispatcher(nextDispatcher);
    activeOutboundDispatcher = { kind: "proxy", fingerprint, dispatcher: nextDispatcher };
    closeDispatcherSafely(previousManaged?.dispatcher);
    return;
  }

  if (previousManaged?.kind === "direct" || previousManaged?.kind === "builtin-env-proxy") {
    return;
  }
  if (previousManaged?.kind === "proxy") {
    const nextDispatcher = new undici.Agent({ allowH2: false });
    undici.setGlobalDispatcher(nextDispatcher);
    activeOutboundDispatcher = {
      kind: "direct",
      fingerprint: "direct",
      dispatcher: nextDispatcher,
    };
    closeDispatcherSafely(previousManaged.dispatcher);
    return;
  }

  activeOutboundDispatcher = undefined;
  if (builtinFetchUsesHttp2(process.versions.undici)) {
    installHttp1FetchDispatcher();
    const installed = undici.getGlobalDispatcher();
    const isBuiltinEnvProxy = installed.constructor.name === "EnvHttpProxyAgent";
    activeOutboundDispatcher = {
      kind: isBuiltinEnvProxy ? "builtin-env-proxy" : "direct",
      fingerprint: isBuiltinEnvProxy ? "builtin-env-proxy" : "direct",
      dispatcher: installed,
    };
  }
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

type CaStore = {
  getCACertificates: typeof NodeTls.getCACertificates;
  setDefaultCACertificates?: typeof NodeTls.setDefaultCACertificates | undefined;
};

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current);
  // oxlint-disable-next-line effecttsgo/global-date -- TLS is configured before the CLI runtime starts.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added = tls
    .getCACertificates("system")
    .filter(
      (cert) =>
        !known.has(cert) && new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now,
    );
  if (added.length === 0) return;
  const ca = [...current, ...added];
  if (tls.setDefaultCACertificates) {
    tls.setDefaultCACertificates(ca);
    return;
  }
  // Node 22.16-22.18 and 23 need fetch to carry the CAs on direct, proxy and tunneled connections.
  const undici = loadUndici();
  undici.setGlobalDispatcher(
    makeHttp1Dispatcher(undici, { connect: { ca }, proxyTls: { ca }, requestTls: { ca } }),
  );
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
