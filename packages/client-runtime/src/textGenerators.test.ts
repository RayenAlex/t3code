import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { mSource, msg } from "gt-i18n";
import {
  nextTextGeneratorId,
  projectMemoryHttpGrantLockFor,
  textGeneratorIsPlainHttp,
} from "./textGenerators.ts";

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      providerInstances: {
        [ProviderInstanceId.make("openai")]: { driver: ProviderDriverKind.make("codex") },
      },
      textGenerators: {
        [ProviderInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const providers = [{ instanceId: ProviderInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, providers)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, providers)).toBe("openrouter");
  });
});

describe("text generator grant helpers", () => {
  it("flags only a plain http:// address, however it is spelled", () => {
    expect(textGeneratorIsPlainHttp("http://gateway.example/v1")).toBe(true);
    expect(textGeneratorIsPlainHttp(" HTTP://gateway.example:8080/v1 ")).toBe(true);
    expect(textGeneratorIsPlainHttp("https://gateway.example/v1")).toBe(false);
    expect(textGeneratorIsPlainHttp("HTTPS://gateway.example/v1")).toBe(false);
    expect(textGeneratorIsPlainHttp("localhost:11434/v1")).toBe(false);
  });

  it("locks a grant on an older server, for a read-only session, and under a managed policy", () => {
    const update = mSource(
      projectMemoryHttpGrantLockFor({
        honorsGrants: false,
        canManage: true,
        managedLock: null,
      }) ?? msg(""),
    );
    expect(update).toContain("Update this environment");
    expect(
      mSource(
        projectMemoryHttpGrantLockFor({
          honorsGrants: true,
          canManage: false,
          managedLock: null,
        }) ?? msg(""),
      ),
    ).toBe("View only");
    const managed = msg`Managed by ${{ organization: "Acme" }}.`;
    expect(
      projectMemoryHttpGrantLockFor({ honorsGrants: true, canManage: true, managedLock: managed }),
    ).toBe(managed);
    expect(
      projectMemoryHttpGrantLockFor({ honorsGrants: true, canManage: true, managedLock: null }),
    ).toBeNull();
  });
});
