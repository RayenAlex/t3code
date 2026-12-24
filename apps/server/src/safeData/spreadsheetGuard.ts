import {
  DEFAULT_SAFE_DATA_SETTINGS,
  isProtectedSpreadsheetFile,
  type SafeDataSettings,
} from "@t3tools/contracts/safeData";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSettings from "../serverSettings.ts";

export type SafeDataProtectionPolicy = Pick<
  SafeDataSettings,
  "enabled" | "blockProtectedSpreadsheets"
>;

export const readSafeDataSettings: Effect.Effect<SafeDataSettings> = Effect.gen(function* () {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settingsService)) {
    return DEFAULT_SAFE_DATA_SETTINGS;
  }
  return yield* settingsService.value.getSettings.pipe(
    Effect.map((settings) => settings.safeData),
    Effect.orElseSucceed(() => DEFAULT_SAFE_DATA_SETTINGS),
  );
});

export function isSpreadsheetProtectedBySettings(
  safeData: SafeDataProtectionPolicy,
  fileName: string | null | undefined,
  mimeType?: string | null,
): boolean {
  return (
    safeData.enabled &&
    isProtectedSpreadsheetFile(fileName, mimeType, {
      blockProtectedSpreadsheets: safeData.blockProtectedSpreadsheets,
    })
  );
}
