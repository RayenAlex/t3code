import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import externalPanelSource from "../panels/external-web.tsx?raw";

import {
  canOpenAgyMonitorLocally,
  externalPanelDocument,
  parseExternalPanelUrl,
} from "./externalUrl";

describe("external panels", () => {
  const appOrigin = "https://app.t3.codes";

  it.each([
    "/panel",
    "//example.com/panel",
    "https:example.com/panel",
    "https:///example.com/panel",
    "https://app.t3.codes:443/panel",
    "https://user@example.com/",
    "http://example.com/",
    "blob:https://app.t3.codes/id",
    "data:text/html,panel",
    "about:blank",
  ])("blocks %s before building an iframe", (candidate) => {
    expect(parseExternalPanelUrl(candidate, appOrigin)).toBeNull();
    expect(externalPanelDocument(candidate, "Panel", appOrigin)).toBeNull();
  });

  it("permits an independent origin and scopes every iframe navigation to it", () => {
    const html = externalPanelDocument(
      "https://metrics.example/panel?a=1&b=2",
      'A" < B',
      appOrigin,
    );
    expect(html).toContain("default-src 'none'; frame-src https://metrics.example;");
    expect(html).toContain('sandbox="allow-scripts allow-same-origin allow-forms"');
    expect(html).toContain("a=1&amp;b=2");
    expect(html).toContain("A&quot; &lt; B");
    expect(html).not.toContain("postMessage");
  });

  it("does not send telemetry to framed documents", () => {
    expect(externalPanelSource).not.toMatch(/\bpostMessage\b/u);
  });

  it("rejects HTTP sources whose CSP scheme upgrade could reach the application", () => {
    expect(
      externalPanelDocument("http://localhost:8787", "Panel", "https://localhost:8787"),
    ).toBeNull();
  });
});

describe("AGY-Monitor loopback access", () => {
  const base = {
    environmentId: EnvironmentId.make("host"),
    label: "Host",
  };
  const localUrl = "http://127.0.0.1:3773";
  const primary = new PrimaryConnectionTarget({
    ...base,
    httpBaseUrl: localUrl,
    wsBaseUrl: "ws://127.0.0.1:3773",
  });
  const bearerAuth = { _tag: "Bearer", token: "desktop-session-token" } as const;
  const connection = { target: primary, httpBaseUrl: localUrl, httpAuthorization: null };
  const bearerPrimaryConnection = {
    target: primary,
    httpBaseUrl: localUrl,
    httpAuthorization: bearerAuth,
  };

  const installDesktop = () =>
    vi.stubGlobal("window", {
      location: { origin: localUrl },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps: () => [
          { id: PRIMARY_LOCAL_ENVIRONMENT_ID, httpBaseUrl: localUrl, wsBaseUrl: primary.wsBaseUrl },
        ],
      },
    });
  afterEach(() => vi.unstubAllGlobals());

  it("allows a matching Electron-managed primary loopback with or without bearer auth", () => {
    installDesktop();
    expect(canOpenAgyMonitorLocally(connection)).toBe(true);
    expect(canOpenAgyMonitorLocally(bearerPrimaryConnection)).toBe(true);
    expect(
      canOpenAgyMonitorLocally({
        ...bearerPrimaryConnection,
        httpBaseUrl: "http://127.0.0.1:9876",
      }),
    ).toBe(false);
    const otherTarget = new PrimaryConnectionTarget({
      ...base,
      httpBaseUrl: localUrl,
      wsBaseUrl: "ws://127.0.0.1:9876",
    });
    expect(canOpenAgyMonitorLocally({ ...bearerPrimaryConnection, target: otherTarget })).toBe(
      false,
    );
  });

  it("blocks a browser primary on 127.0.0.1, including manual SSH forwarding", () => {
    vi.stubGlobal("window", { location: { origin: localUrl } });
    expect(canOpenAgyMonitorLocally(connection)).toBe(false);
    expect(canOpenAgyMonitorLocally(bearerPrimaryConnection)).toBe(false);
  });

  it("blocks remote primary, bearer profile, relay, SSH-tunnel, and unloaded connections in Electron", () => {
    installDesktop();
    expect(
      canOpenAgyMonitorLocally({
        target: primary,
        httpBaseUrl: "https://remote.example",
        httpAuthorization: { _tag: "Bearer", token: "remote-token" },
      }),
    ).toBe(false);
    const bearerProfile = new BearerConnectionTarget({ ...base, connectionId: "remote-bearer" });
    const relay = new RelayConnectionTarget(base);
    const tunnel = new SshConnectionTarget({ ...base, connectionId: "tunnel" });
    for (const target of [bearerProfile, relay, tunnel]) {
      expect(
        canOpenAgyMonitorLocally({
          target,
          httpBaseUrl: localUrl,
          httpAuthorization: { _tag: "Bearer", token: "token" },
        }),
      ).toBe(false);
    }
    expect(canOpenAgyMonitorLocally(undefined)).toBe(false);
  });
});
