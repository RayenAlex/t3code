import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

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

  it("allows the host's direct loopback primary connection", () => {
    expect(
      canOpenAgyMonitorLocally({ target: primary, httpBaseUrl: localUrl, httpAuthorization: null }),
    ).toBe(true);
  });

  it("blocks remote primary, relay, and SSH-tunnel connections", () => {
    expect(
      canOpenAgyMonitorLocally({
        target: primary,
        httpBaseUrl: "https://remote.example",
        httpAuthorization: null,
      }),
    ).toBe(false);
    const relay = new RelayConnectionTarget(base);
    const tunnel = new SshConnectionTarget({ ...base, connectionId: "tunnel" });
    for (const target of [relay, tunnel]) {
      expect(
        canOpenAgyMonitorLocally({ target, httpBaseUrl: localUrl, httpAuthorization: null }),
      ).toBe(false);
    }
    expect(canOpenAgyMonitorLocally(undefined)).toBe(false);
  });
});
