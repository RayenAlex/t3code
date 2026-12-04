import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  DEFAULT_SAFE_DATA_SETTINGS,
  formatSafeDatasetHandle,
  isProtectedSpreadsheetFile,
  isSafeIngestSupportedSpreadsheetFile,
  SAFE_DATA_ROUTES,
} from "./safeData.ts";
import { DEFAULT_SERVER_SETTINGS, ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("safeData contracts", () => {
  it("defaults ServerSettings.safeData conservatively without affecting existing configs", () => {
    expect(DEFAULT_SERVER_SETTINGS.safeData).toEqual(DEFAULT_SAFE_DATA_SETTINGS);
    expect(DEFAULT_SERVER_SETTINGS.safeData).toEqual({
      enabled: false,
      defaultTier: "L1",
      blockProtectedSpreadsheets: true,
      daemonEndpoint: "",
      daemonCommand: "",
      daemonDataDir: "",
      daemonPort: null,
      autoStartDaemon: true,
    });
    expect(decodeServerSettings({}).safeData).toEqual(DEFAULT_SAFE_DATA_SETTINGS);
    expect(
      decodeServerSettings({
        safeData: { enabled: true, defaultTier: "L2", daemonPort: 8765 },
      }).safeData,
    ).toMatchObject({
      enabled: true,
      defaultTier: "L2",
      blockProtectedSpreadsheets: true,
      daemonPort: 8765,
    });
    expect(
      decodeServerSettingsPatch({
        safeData: { enabled: true, blockProtectedSpreadsheets: false },
      }).safeData,
    ).toEqual({ enabled: true, blockProtectedSpreadsheets: false });
  });

  it("classifies .xlsx and sibling spreadsheet formats accurately", () => {
    expect(isSafeIngestSupportedSpreadsheetFile("salary.XLSX")).toBe(true);
    expect(
      isSafeIngestSupportedSpreadsheetFile(
        "unnamed",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    ).toBe(true);
    expect(isSafeIngestSupportedSpreadsheetFile("legacy.xls")).toBe(false);
    expect(isSafeIngestSupportedSpreadsheetFile("export.csv")).toBe(false);

    expect(isProtectedSpreadsheetFile("salary.xlsx")).toBe(true);
    expect(isProtectedSpreadsheetFile("legacy.xls")).toBe(true);
    expect(isProtectedSpreadsheetFile("export.csv")).toBe(true);
    expect(isProtectedSpreadsheetFile("export.csv", "text/csv; charset=utf-8")).toBe(true);
    expect(
      isProtectedSpreadsheetFile("legacy.xls", null, { blockProtectedSpreadsheets: false }),
    ).toBe(false);
    expect(
      isProtectedSpreadsheetFile("salary.xlsx", null, { blockProtectedSpreadsheets: false }),
    ).toBe(true);
    expect(isProtectedSpreadsheetFile("notes.docx")).toBe(false);
    expect(isProtectedSpreadsheetFile("report.pdf", "application/pdf")).toBe(false);
    expect(isProtectedSpreadsheetFile("salary.xlsx.txt", "text/plain")).toBe(false);
  });

  it("formats opaque SafeDataset handles and routes", () => {
    expect(formatSafeDatasetHandle("ds_a9f2", "L1")).toBe("[SafeDataset: ds_a9f2 | mode=L1]");
    expect(SAFE_DATA_ROUTES.approveCommitStaging("stg_1")).toBe(
      "/api/safe-data/stagings/stg_1/approve-commit",
    );
    expect(SAFE_DATA_ROUTES.downloadExport("exp_1")).toBe("/api/safe-data/exports/exp_1/download");
  });
});
