// oxlint-disable effecttsgo/node-builtin-import -- the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  clearWindowsSystemProxyCache,
  configureOutboundFetch,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  makeProxyFetch,
  parseWindowsSystemProxy,
  readWindowsSystemProxy,
  resolveEnvHttpProxy,
  trustSystemCertificates,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  clearWindowsSystemProxyCache();
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("outbound proxy configuration", () => {
  it("parses valid HTTP/HTTPS proxy env vars, ignores SOCKS/invalid values, and preserves loopback bypass", () => {
    expect(
      resolveEnvHttpProxy({
        HTTPS_PROXY: "http://127.0.0.1:7893",
        HTTP_PROXY: "socks5h://127.0.0.1:7893",
        NO_PROXY: "192.168.100.100",
      }),
    ).toEqual({
      httpsProxy: "http://127.0.0.1:7893/",
      noProxy: "192.168.100.100,localhost,127.0.0.1,::1",
    });

    expect(
      resolveEnvHttpProxy({
        HTTPS_PROXY: "http://127.0.0.1:7893",
        NODE_USE_ENV_PROXY: "0",
      }),
    ).toBeUndefined();

    expect(
      resolveEnvHttpProxy({
        http_proxy: "",
        HTTP_PROXY: "http://127.0.0.1:7893",
        https_proxy: "   ",
        HTTPS_PROXY: "http://127.0.0.1:8443",
        no_proxy: "",
        NO_PROXY: "192.168.100.100",
      }),
    ).toEqual({
      httpProxy: "http://127.0.0.1:7893/",
      httpsProxy: "http://127.0.0.1:8443/",
      noProxy: "192.168.100.100,localhost,127.0.0.1,::1",
    });

    expect(
      resolveEnvHttpProxy({
        http_proxy: "socks5h://127.0.0.1:7893",
        HTTP_PROXY: "http://127.0.0.1:7893",
      }),
    ).toEqual({
      httpProxy: "http://127.0.0.1:7893/",
      noProxy: "localhost,127.0.0.1,::1",
    });
  });

  it("reuses unchanged proxy dispatchers and switches back to a direct HTTP/1 agent when cleared", async () => {
    configureOutboundFetch({ HTTP_PROXY: "http://127.0.0.1:7893" });
    const firstProxy = Undici.getGlobalDispatcher();
    expect(firstProxy).toBeInstanceOf(Undici.EnvHttpProxyAgent);
    const firstClose = vi.spyOn(firstProxy, "close");

    configureOutboundFetch({ http_proxy: "", HTTP_PROXY: "http://127.0.0.1:7893/" });
    expect(Undici.getGlobalDispatcher()).toBe(firstProxy);
    expect(firstClose).not.toHaveBeenCalled();

    configureOutboundFetch({ HTTP_PROXY: "http://127.0.0.1:7894" });
    const secondProxy = Undici.getGlobalDispatcher();
    expect(secondProxy).toBeInstanceOf(Undici.EnvHttpProxyAgent);
    expect(secondProxy).not.toBe(firstProxy);
    expect(firstClose).toHaveBeenCalled();
    const secondClose = vi.spyOn(secondProxy, "close");

    configureOutboundFetch({});
    const directAgent = Undici.getGlobalDispatcher();
    expect(directAgent).toBeInstanceOf(Undici.Agent);
    expect(directAgent).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);
    expect(secondClose).toHaveBeenCalled();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    const directClose = vi.spyOn(directAgent, "close");
    configureOutboundFetch({});
    expect(Undici.getGlobalDispatcher()).toBe(directAgent);
    expect(directClose).not.toHaveBeenCalled();
  });

  it("parses Windows Internet Settings registry proxy entries", () => {
    expect(
      parseWindowsSystemProxy(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7893
`),
    ).toBeUndefined();

    expect(
      parseWindowsSystemProxy(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7893
    ProxyOverride    REG_SZ    localhost;192.168.100.100;<local>
`),
    ).toEqual({
      httpProxy: "http://127.0.0.1:7893/",
      httpsProxy: "http://127.0.0.1:7893/",
      noProxy: "localhost,192.168.100.100,127.0.0.1,::1",
    });

    expect(
      parseWindowsSystemProxy(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
`),
    ).toEqual({
      httpProxy: "http://127.0.0.1:8080/",
      httpsProxy: "http://127.0.0.1:8443/",
      noProxy: "localhost,127.0.0.1,::1",
    });
  });

  it("caches Windows system proxy reads for 30 seconds and coalesces concurrent lookups", async () => {
    let now = 1_000;
    let registryOutput = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7893
`;
    const queryRegistry = vi.fn(async () => registryOutput);

    expect(
      await readWindowsSystemProxy("darwin", { now: () => now, queryRegistry }),
    ).toBeUndefined();
    expect(queryRegistry).not.toHaveBeenCalled();

    const [first, concurrent] = await Promise.all([
      readWindowsSystemProxy("win32", { now: () => now, queryRegistry }),
      readWindowsSystemProxy("win32", { now: () => now, queryRegistry }),
    ]);
    expect(first).toEqual({
      httpProxy: "http://127.0.0.1:7893/",
      httpsProxy: "http://127.0.0.1:7893/",
      noProxy: "localhost,127.0.0.1,::1",
    });
    expect(concurrent).toEqual(first);
    expect(queryRegistry).toHaveBeenCalledTimes(1);

    registryOutput = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7894
`;
    now += 29_999;
    expect(await readWindowsSystemProxy("win32", { now: () => now, queryRegistry })).toEqual(first);
    expect(queryRegistry).toHaveBeenCalledTimes(1);

    now += 1;
    expect(await readWindowsSystemProxy("win32", { now: () => now, queryRegistry })).toEqual({
      httpProxy: "http://127.0.0.1:7894/",
      httpsProxy: "http://127.0.0.1:7894/",
      noProxy: "localhost,127.0.0.1,::1",
    });
    expect(queryRegistry).toHaveBeenCalledTimes(2);

    clearWindowsSystemProxyCache();
    registryOutput = `
    ProxyEnable    REG_DWORD    0x0
`;
    expect(
      await readWindowsSystemProxy("win32", { now: () => now, queryRegistry }),
    ).toBeUndefined();
    expect(queryRegistry).toHaveBeenCalledTimes(3);
  });

  it.effect(
    "routes non-loopback requests through HTTP_PROXY via configureOutboundFetch and makeProxyFetch",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const proxyServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((request, response) => {
                  seen.push(request.url ?? "");
                  response.writeHead(200, { "content-type": "text/plain" });
                  response.end("proxied");
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as NodeNet.AddressInfo).port}`;

        configureOutboundFetch({ HTTP_PROXY: proxyUrl });
        expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);

        const globalResponse = yield* HttpClient.get(
          "http://antigravity.example.invalid/quota",
        ).pipe(
          Effect.flatMap((response) => response.text),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(globalResponse).toBe("proxied");

        expect(yield* Effect.promise(() => versionViaGlobalDispatcher())).toBe("1.1");

        const scopedResponse = yield* Effect.acquireUseRelease(
          Effect.sync(() => makeProxyFetch({ httpProxy: proxyUrl })),
          (scoped) =>
            HttpClient.get("http://antigravity.example.invalid/scoped").pipe(
              Effect.flatMap((response) => response.text),
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, scoped.fetch),
            ),
          (scoped) => Effect.promise(() => scoped.close()),
        );
        expect(scopedResponse).toBe("proxied");

        expect(seen).toEqual([
          "http://antigravity.example.invalid/quota",
          "http://antigravity.example.invalid/scoped",
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect.each([
    { path: "Node TLS", fallback: false },
    { path: "the HTTP/1.1 proxy dispatcher", fallback: true },
  ])("trusts a system-only CA via $path", ({ fallback }) =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: fallback ? undefined : NodeTls.setDefaultCACertificates,
      });
      const version = yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      if (fallback) expect(version).toBe("1.1");
    }).pipe(Effect.scoped),
  );
});

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });
});
