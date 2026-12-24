import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { __setSafeDataClientForTests, SafeDataApiError, type SafeDataClient } from "./api";
import { intakeSafeSpreadsheets, partitionIntakeFiles } from "./intake";
import {
  matchesRecordFilter,
  normalizeDiffBlocks,
  resolveDetectionDisplayText,
  splitMaskedTextIntoSegments,
} from "./recordsModel";
import { appendSafeDatasetHandlesToPrompt, useSafeDatasetStore } from "./store";

function createMockClient(overrides: Partial<SafeDataClient> = {}): SafeDataClient {
  const unexpected = () => {
    throw new Error("Unexpected safeDataApi call");
  };
  return {
    health: unexpected,
    listConnections: unexpected,
    upsertConnection: unexpected,
    testConnection: unexpected,
    deleteConnection: unexpected,
    listDatasets: unexpected,
    uploadDataset: unexpected,
    previewDataset: unexpected,
    updateDatasetPolicy: unexpected,
    deleteDataset: unexpected,
    listRecords: unexpected,
    getRecord: unexpected,
    revealRecord: unexpected,
    allowRecord: unexpected,
    recordIntercept: unexpected,
    getStagingDiff: unexpected,
    approveCommitStaging: unexpected,
    discardStaging: unexpected,
    createExportTicket: unexpected,
    downloadExport: unexpected,
    viewBrowseJson: unexpected,
    ...overrides,
  };
}

afterEach(() => {
  __setSafeDataClientForTests(null);
  useSafeDatasetStore.setState({
    datasetsByTargetKey: {},
    recordCountByEnvironmentId: {},
    panelOpen: false,
    panelEnvironmentId: null,
    initialRecordId: null,
    initialDatasetId: null,
  });
});

describe("safe-xlsx partition & handle helpers", () => {
  it("partitions .xlsx, protected siblings (.xls/.csv/.tsv), and ordinary files (.xlsx.txt/.png)", () => {
    const xlsx = new File(["pk"], "payroll.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const xls = new File(["bin"], "legacy.xls", { type: "application/vnd.ms-excel" });
    const csv = new File(["a,b"], "customers.csv", { type: "text/csv" });
    const xlsxTxt = new File(["hello"], "notes.xlsx.txt", { type: "text/plain" });
    const png = new File(["img"], "shot.png", { type: "image/png" });

    const active = partitionIntakeFiles([xlsx, xls, csv, xlsxTxt, png], {
      enabled: true,
      blockProtectedSpreadsheets: true,
    });
    expect(active.safeXlsxFiles).toEqual([xlsx]);
    expect(active.blockedSiblingFiles).toEqual([xls, csv]);
    expect(active.standardFiles).toEqual([xlsxTxt, png]);

    const disabled = partitionIntakeFiles([xlsx, xls, png], {
      enabled: false,
      blockProtectedSpreadsheets: true,
    });
    expect(disabled.safeXlsxFiles).toEqual([]);
    expect(disabled.blockedSiblingFiles).toEqual([]);
    expect(disabled.standardFiles).toEqual([xlsx, xls, png]);
  });

  it("appends [SafeDataset: <id> | mode=L1|L2] handles without duplicating existing handles", () => {
    expect(
      appendSafeDatasetHandlesToPrompt("Summarize revenue", [
        { datasetId: "ds_1", tier: "L1" },
        { datasetId: "ds_2", tier: "L2" },
      ]),
    ).toBe("Summarize revenue\n\n[SafeDataset: ds_1 | mode=L1]\n[SafeDataset: ds_2 | mode=L2]");

    expect(
      appendSafeDatasetHandlesToPrompt("Use [SafeDataset: ds_1 | mode=L1]", [
        { datasetId: "ds_1", tier: "L1" },
      ]),
    ).toBe("Use [SafeDataset: ds_1 | mode=L1]");

    expect(appendSafeDatasetHandlesToPrompt("", [{ datasetId: "ds_1", tier: "L1" }])).toBe(
      "[SafeDataset: ds_1 | mode=L1]",
    );
  });
});

describe("intakeSafeSpreadsheets fail-closed behavior", () => {
  it("stages uploaded .xlsx dataset at L1 and updates store", async () => {
    const envId = EnvironmentId.make("env-safe-ok");
    __setSafeDataClientForTests(
      createMockClient({
        uploadDataset: vi.fn().mockResolvedValue({
          datasetId: "ds_payroll",
          filename: "payroll.xlsx",
          totalRows: 120,
          tier: "L1",
          sheets: ["Sheet1"],
          columns: { Sheet1: ["name", "phone"] },
          formula_warnings: [],
          audit_record_id: "aud_1",
          created_at: "2026-12-03T12:00:00Z",
        }),
      }),
    );

    const file = new File(["xlsx-bytes"], "payroll.xlsx");
    const result = await intakeSafeSpreadsheets({
      environmentId: envId,
      targetKey: "draft:1",
      files: [file],
      safeData: {
        enabled: true,
        defaultTier: "L1",
        blockProtectedSpreadsheets: true,
      },
      surface: "drop",
    });

    expect(result.errorMessage).toBeNull();
    expect(result.uploaded).toHaveLength(1);
    expect(result.uploaded[0]).toMatchObject({
      datasetId: "ds_payroll",
      tier: "L1",
      totalRows: 120,
      auditRecordId: "aud_1",
    });
    expect(useSafeDatasetStore.getState().datasetsByTargetKey["draft:1"]).toHaveLength(1);
    expect(useSafeDatasetStore.getState().recordCountByEnvironmentId[envId]).toBe(1);
  });

  it("blocks fail-closed when daemon is unreachable and does not stage dataset", async () => {
    const envId = EnvironmentId.make("env-safe-down");
    __setSafeDataClientForTests(
      createMockClient({
        uploadDataset: vi.fn().mockRejectedValue(
          new SafeDataApiError({
            status: 503,
            code: "safe_data_daemon_unreachable",
            reason: "Daemon offline",
          }),
        ),
      }),
    );

    const file = new File(["xlsx-bytes"], "secret.xlsx");
    const result = await intakeSafeSpreadsheets({
      environmentId: envId,
      targetKey: "draft:down",
      files: [file],
      safeData: {
        enabled: true,
        defaultTier: "L1",
        blockProtectedSpreadsheets: true,
      },
      surface: "drop",
    });

    expect(result.uploaded).toEqual([]);
    expect(result.errorMessage).toContain("fail-closed");
    expect(useSafeDatasetStore.getState().datasetsByTargetKey["draft:down"]).toBeUndefined();
  });

  it("blocks .xls siblings and fires intercept audit best-effort", async () => {
    const envId = EnvironmentId.make("env-safe-xls");
    const recordIntercept = vi.fn().mockResolvedValue({ ok: true, record_id: "aud_block" });
    __setSafeDataClientForTests(createMockClient({ recordIntercept }));

    const result = await intakeSafeSpreadsheets({
      environmentId: envId,
      targetKey: "draft:xls",
      files: [new File(["legacy"], "legacy.xls")],
      safeData: {
        enabled: true,
        defaultTier: "L1",
        blockProtectedSpreadsheets: true,
      },
      surface: "paperclip",
    });

    expect(result.uploaded).toEqual([]);
    expect(result.errorMessage).toContain("legacy.xls");
    expect(recordIntercept).toHaveBeenCalledWith(envId, {
      filename: "legacy.xls",
      reason: "unsupported_protected_spreadsheet",
      surface: "paperclip",
      agent: "composer",
    });
  });
});

describe("masking records view model", () => {
  it("splits masked placeholder tokens and masks plaintext until lazy reveal succeeds", () => {
    const token = "{{PHONE_a2b3c4d5e6f7}}";
    const segments = splitMaskedTextIntoSegments(`Call ${token} today`);
    expect(segments).toEqual([
      { kind: "text", text: "Call ", key: expect.any(String) },
      { kind: "token", token, key: expect.any(String) },
      { kind: "text", text: " today", key: expect.any(String) },
    ]);

    const detection = {
      token,
      category: "PHONE",
      count: 2,
      detector: "regex_cn_phone",
      locations: [{ table: "users", row: 1, col: "mobile" }],
      allowed: false,
    };

    expect(
      resolveDetectionDisplayText({
        detection,
        revealed: undefined,
        isFocused: false,
        expiredLabel: "Original value expired",
        releasedLabel: "Allowlisted (unmasked)",
      }),
    ).toEqual({ text: "138••••••••", expired: false });

    expect(
      resolveDetectionDisplayText({
        detection,
        revealed: { available: true, token, kind: "PHONE", plaintext: "13800138000", reason: null },
        isFocused: true,
        expiredLabel: "Original value expired",
        releasedLabel: "Allowlisted (unmasked)",
      }),
    ).toEqual({ text: "13800138000", expired: false });

    expect(
      resolveDetectionDisplayText({
        detection,
        revealed: {
          available: false,
          token,
          kind: "PHONE",
          plaintext: null,
          reason: "expired_or_restarted",
        },
        isFocused: true,
        expiredLabel: "Original value expired",
        releasedLabel: "Allowlisted (unmasked)",
      }),
    ).toEqual({ text: "Original value expired", expired: true });
  });

  it("filters records by source tab and keyword query, and normalizes diff blocks", () => {
    const dbRecord = {
      record_id: "rec_1",
      created_at: "2026-12-03T10:00:00Z",
      updated_at: "2026-12-03T10:00:00Z",
      source: "mysql" as const,
      agent: "claude",
      target_name: "prod.users",
      summary: "Masked 2 rows",
      tier: "L2" as const,
      policy_version: "v1",
      status: "masked" as const,
      category_counts: { PHONE: 2 },
      total_masked_count: 2,
      steps: [],
      detections: [],
      metadata: {},
      dataset_id: null,
      connection_id: "prod",
      staging_id: null,
      export_id: null,
      browse_id: null,
    };
    const xlsxRecord = {
      ...dbRecord,
      record_id: "rec_2",
      source: "xlsx" as const,
      target_name: "q4_payroll.xlsx",
      summary: "Staged 45 rows",
      category_counts: { ID_CARD: 5 },
      dataset_id: "ds_q4",
      connection_id: null,
    };

    expect(matchesRecordFilter(dbRecord, "db", "PHONE")).toBe(true);
    expect(matchesRecordFilter(dbRecord, "xlsx", "")).toBe(false);
    expect(matchesRecordFilter(xlsxRecord, "xlsx", "ds_q4")).toBe(true);

    const normalized = normalizeDiffBlocks(
      {
        ...dbRecord,
        diffBlocks: [
          {
            row: 1,
            fields: [
              {
                column: "phone",
                token: "{{PHONE_a2b3c4d5e6f7}}",
                masked: "{{PHONE_a2b3c4d5e6f7}}",
              },
            ],
          },
        ],
        staging: null,
        memoryOnlyNotice: "",
        prevRecordId: null,
        nextRecordId: null,
      },
      null,
    );
    expect(normalized).toEqual([
      {
        title: "prod.users",
        subtitle: "row[1]",
        fields: [
          {
            column: "phone",
            token: "{{PHONE_a2b3c4d5e6f7}}",
            masked: "{{PHONE_a2b3c4d5e6f7}}",
          },
        ],
      },
    ]);
  });
});
