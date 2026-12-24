import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ZcodeSettings } from "./settings.ts";

const TILE =
  "M5.5 1H18.5A4.5 4.5 0 0 1 23 5.5V18.5A4.5 4.5 0 0 1 18.5 23H5.5A4.5 4.5 0 0 1 1 18.5V5.5A4.5 4.5 0 0 1 5.5 1Z";
const Z_GLYPH = "M6.5 6.75H17.5V9.1L10.35 14.9H17.5V17.25H6.5V14.9L13.65 9.1H6.5V6.75Z";

export const zcodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("zcode"),
  label: "ZCode",
  featured: false,
  badgeLabel: "Early Access",
  modelFamilies: ["GLM-", "GLM "],
  settingsSchema: ZcodeSettings,
  environmentFields: [
    {
      name: "ZCODE_CREDENTIAL_SECRET",
      label: "Credential secret",
      description:
        "Optional. Unlocks `enc:v2:env:` ZCode credentials on headless or WSL hosts without an OS keyring.",
      placeholder: "Paste credential secret",
      sensitive: true,
    },
    {
      name: "ANTHROPIC_API_KEY",
      label: "API key override",
      description: "Optional. Overrides the configured ZCode provider API key for this instance.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#2563EB", dark: "#2563EB" },
    paths: [
      { d: `${TILE}${Z_GLYPH}`, fillRule: "evenodd" },
      { d: Z_GLYPH, fill: { light: "#FFFFFF", dark: "#FFFFFF" } },
    ],
  },
});
