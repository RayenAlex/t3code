import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ZcodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    bridgePath: makeBinaryPathSetting("").pipe(
      Schema.annotateKey({
        title: "ACP bridge path",
        description:
          "Path to zcode-acp-server, a launcher script, or an ACP-capable ZCode CLI. Leave blank to auto-detect.",
        providerSettingsForm: { placeholder: "zcode-acp-server", clearWhenEmpty: "omit" },
      }),
    ),
    binaryPath: makeBinaryPathSetting("").pipe(
      Schema.annotateKey({
        title: "ZCode CLI path",
        description:
          "Optional path to zcode or zcode.cjs. Leave blank to auto-detect from ZCode Desktop or WSL Source Server.",
        providerSettingsForm: { placeholder: "zcode", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["bridgePath", "binaryPath"],
  },
);
export type ZcodeSettings = typeof ZcodeSettings.Type;
