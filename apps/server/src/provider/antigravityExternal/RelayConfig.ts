import type { AntigravitySettings } from "@t3tools/contracts/settings";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";

export type RelayRole = "planner" | "executor";
export type RelayTarget =
  | { readonly source: "official"; readonly model: string }
  | {
      readonly source: "external";
      readonly model: string;
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly wireApi: "chat" | "responses";
      readonly effort?: string;
    }
  | {
      readonly source: "provider";
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly effort?: string;
    };

export type RelayConfig = Readonly<Record<RelayRole, RelayTarget>>;

export function validateRelayEndpoint(value: string | undefined) {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    return;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /(^|\.)(?:google\.com|googleapis\.com|googleusercontent\.com|gstatic\.com)$/.test(host) ||
    host === "169.254.169.254" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        (host === "localhost" || host === "127.0.0.1" || host === "[::1]")
      ))
  )
    return;
  return url.href.replace(/\/+$/, "");
}

export function resolveRelayConfig(
  settings: AntigravitySettings,
  options?: { readonly instanceId?: ProviderInstanceId | undefined },
) {
  const mode = settings.relayMode ?? "off";
  if (mode === "off") return {};
  if (settings.authMethod !== "oauth-personal") {
    return { issue: "Orchestrator relay requires the Google account sign-in method." };
  }
  if (
    settings.relayExecutorSource === "provider" &&
    options?.instanceId !== undefined &&
    settings.relayExecutorInstanceId === options.instanceId
  ) {
    return { issue: "Choose a different T3 provider instance for the relay executor." };
  }
  const role = (name: RelayRole): RelayTarget | undefined => {
    const key = name === "planner" ? "relayPlanner" : "relayExecutor";
    const model = settings[`${key}Model`];
    if (!model || model.length > 256) return;
    if (name === "executor" && settings.relayExecutorSource === "provider") {
      const instanceId = settings.relayExecutorInstanceId;
      const effort = settings.relayExecutorEffort;
      if (!instanceId || (effort && !/^[\w-]{1,32}$/.test(effort))) return;
      return {
        source: "provider",
        instanceId,
        model,
        ...(effort ? { effort } : {}),
      };
    }
    if (mode === "mixed" && settings[`${key}Source`] === "official")
      return { source: "official", model };
    const baseUrl = validateRelayEndpoint(settings[`${key}BaseUrl`]);
    const apiKey = settings[`${key}ApiKey`] ?? "";
    const effort = settings[`${key}Effort`];
    if (!baseUrl || apiKey === SECRET_REDACTED || (effort && !/^[\w-]{1,32}$/.test(effort))) return;
    return {
      source: "external",
      model,
      baseUrl,
      apiKey,
      wireApi: settings[`${key}WireApi`] ?? "chat",
      ...(effort ? { effort } : {}),
    };
  };
  const planner = role("planner");
  const executor = role("executor");
  if (!planner || !executor) {
    return {
      issue:
        "Configure both relay models and use HTTPS for external endpoints (HTTP is allowed on loopback only).",
    };
  }
  const officialCount =
    Number(planner.source === "official") + Number(executor.source === "official");
  if (
    mode === "external-only"
      ? officialCount !== 0
      : officialCount > 1 || (officialCount === 0 && executor.source !== "provider")
  ) {
    return {
      issue:
        "Mixed relay needs one Google model and one external model. External-only relay needs two external models.",
    };
  }
  return { config: { planner, executor } satisfies RelayConfig };
}
