import { describe, expect, it } from "@effect/vitest";

import { codexLaunchArgModelProvider, parseCodexConfigToml } from "./codexConfigToml.ts";

describe("parseCodexConfigToml", () => {
  it("extracts model_provider, openai_base_url, and custom provider tables", () => {
    const parsed = parseCodexConfigToml(`
      # comment
      model_provider = "corp-gw"
      openai_base_url = "https://fallback.example/v1"

      [model_providers."corp-gw"]
      base_url = "https://corp.example/v1" # inline comment
      wire_api = "chat"
      env_key = "CORP_TOKEN"
      experimental_bearer_token = 'tok#not-a-comment'
      http_headers = { "X-Team" = "core", 'X-Hash' = "a#b,c" }

      [model_providers."corp-gw".http_headers]
      X-Extra = "yes"
    `);
    expect(parsed).toEqual({
      modelProvider: "corp-gw",
      openaiBaseUrl: "https://fallback.example/v1",
      modelProviders: {
        "corp-gw": {
          baseUrl: "https://corp.example/v1",
          wireApi: "chat",
          envKey: "CORP_TOKEN",
          experimentalBearerToken: "tok#not-a-comment",
          httpHeaders: { "X-Team": "core", "X-Hash": "a#b,c", "X-Extra": "yes" },
        },
      },
    });
  });
});

describe("codexLaunchArgModelProvider", () => {
  it("reads -c/--config overrides, keeps the last value, and stops at --", () => {
    expect(codexLaunchArgModelProvider(undefined)).toBeUndefined();
    expect(codexLaunchArgModelProvider("-c model_provider=gateway")).toBe("gateway");
    expect(
      codexLaunchArgModelProvider(
        "-c model_provider=\"first\" --config=model_provider='second' -- -c model_provider=ignored",
      ),
    ).toBe("second");
    expect(codexLaunchArgModelProvider('-c=model_provider="corp-gw"')).toBe("corp-gw");
  });
});
