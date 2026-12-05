import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { parseUrl } from "@t3tools/shared/url";

import {
  isLoopbackHostname,
  readPrimaryEnvironmentTarget,
} from "../../environments/primary/target";

export function parseExternalPanelUrl(
  value: string,
  pageOrigin = globalThis.location?.origin,
): URL | null {
  const input = value.trim();
  if (!/^https?:\/\/[^/\\]/iu.test(input)) return null;
  const url = parseUrl(input);
  if (
    !url ||
    url.username ||
    url.password ||
    url.origin === pageOrigin ||
    !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/iu.test(url.hostname)
  )
    return null;
  if (url.protocol === "https:") return url;
  if (url.protocol !== "http:" || (url.hostname !== "localhost" && url.hostname !== "127.0.0.1")) {
    return null;
  }
  const page = pageOrigin === undefined ? null : parseUrl(pageOrigin);
  // CSP HTTP host sources also match HTTPS upgrades.
  if (page?.protocol === "https:" && page.hostname === url.hostname) return null;
  return url;
}

const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

export function externalPanelDocument(
  value: string,
  title: string,
  pageOrigin: string,
): string | null {
  const url = parseExternalPanelUrl(value, pageOrigin);
  if (!url) return null;

  return `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${escapeAttribute(url.origin)}; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>
<iframe src="${escapeAttribute(url.href)}" title="${escapeAttribute(title)}" sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer"></iframe>`;
}

export function canOpenAgyMonitorLocally(
  connection:
    | Pick<PreparedConnection, "target" | "httpBaseUrl" | "httpAuthorization">
    | null
    | undefined,
): boolean {
  if (
    connection?.target._tag !== "PrimaryConnectionTarget" ||
    connection.httpAuthorization !== null ||
    globalThis.window?.desktopBridge === undefined
  ) {
    return false;
  }
  const url = parseUrl(connection.httpBaseUrl);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !isLoopbackHostname(url.hostname)
  ) {
    return false;
  }
  try {
    const primary = readPrimaryEnvironmentTarget();
    return (
      primary?.source === "desktop-managed" &&
      primary.target.httpBaseUrl === url.href &&
      primary.target.wsBaseUrl === parseUrl(connection.target.wsBaseUrl)?.href
    );
  } catch {
    return false;
  }
}
