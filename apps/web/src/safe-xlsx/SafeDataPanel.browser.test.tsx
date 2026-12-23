import {
  EnvironmentId,
  ThreadId,
  type SafeDataAuditRecord,
  type SafeDataRecordDetailResponse,
  type SafeDataRecordRevealResponse,
  type SafeDataStagingDiffResponse,
} from "@t3tools/contracts";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useComposerAttachmentIntake } from "~/components/chat/useComposerAttachmentIntake";
import { toastManager } from "~/components/ui/toast";
import { type ComposerFileAttachment, DraftId } from "~/composerDraftStore";
import { act, render } from "../../test/render";
import { __setSafeDataClientForTests, SafeDataApiError, type SafeDataClient } from "./api";
import { MaskingRecordsPanel } from "./MaskingRecordsPanel";
import { SafeDatasetChips } from "./SafeDatasetChips";
import { SafeRecordsFooterButton, SafeSpreadsheetButton } from "./SafeSpreadsheetButton";
import { type StagedSafeDataset, useSafeDatasetStore } from "./store";

const EMPTY_DATASETS: ReadonlyArray<StagedSafeDataset> = [];

function createMockClient(overrides: Partial<SafeDataClient> = {}): SafeDataClient {
  const unexpected = () => Promise.reject(new Error("Unexpected safeDataApi call"));
  return {
    health: unexpected,
    listConnections: unexpected,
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

function usingSafeDataMocks(overrides: Partial<SafeDataClient> = {}): Disposable {
  useSafeDatasetStore.setState({
    datasetsByTargetKey: {},
    recordCountByEnvironmentId: {},
    panelOpen: false,
    panelEnvironmentId: null,
    initialRecordId: null,
    initialDatasetId: null,
  });
  __setSafeDataClientForTests(createMockClient(overrides));
  return {
    [Symbol.dispose]() {
      __setSafeDataClientForTests(null);
      useSafeDatasetStore.setState({
        datasetsByTargetKey: {},
        recordCountByEnvironmentId: {},
        panelOpen: false,
        panelEnvironmentId: null,
        initialRecordId: null,
        initialDatasetId: null,
      });
    },
  };
}

it("supports Variant A safe dataset chip L1/L2 toggle, details trigger, and purge delete", async () => {
  const envId = EnvironmentId.make("env-chips");
  const targetKey = "thread:1";

  const updateDatasetPolicy = vi.fn().mockResolvedValue({
    datasetId: "ds_123",
    filename: "payroll.xlsx",
    totalRows: 88,
    tier: "L2",
    sheets: ["Sheet1"],
    columns: { Sheet1: ["name", "phone"] },
    formula_warnings: ["Formula in B2 stripped"],
    audit_record_id: "rec_ds_123",
    created_at: "2026-12-03T12:00:00Z",
  });
  const deleteDataset = vi.fn().mockResolvedValue({ ok: true, deleted: true, datasetId: "ds_123" });

  using _mocks = usingSafeDataMocks({ updateDatasetPolicy, deleteDataset });

  useSafeDatasetStore.getState().addDataset(targetKey, {
    datasetId: "ds_123",
    filename: "payroll.xlsx",
    tier: "L1",
    totalRows: 88,
    maskedCount: null,
    auditRecordId: "rec_ds_123",
    warnings: ["Formula in B2 stripped"],
  });
  useSafeDatasetStore.getState().setRecordCount(envId, 3);

  function Harness() {
    const datasets = useSafeDatasetStore(
      (state) => state.datasetsByTargetKey[targetKey] ?? EMPTY_DATASETS,
    );
    return (
      <div>
        <SafeDatasetChips environmentId={envId} targetKey={targetKey} datasets={datasets} />
        <SafeSpreadsheetButton onPickFiles={() => undefined} />
        <SafeRecordsFooterButton environmentId={envId} />
      </div>
    );
  }

  await using screen = await render(<Harness />);

  await expect.element(screen.getByText("payroll.xlsx")).toBeInTheDocument();
  await expect.element(screen.getByText(/Masking records \(3\)/)).toBeInTheDocument();

  const tierButton = screen.container.querySelector('[data-safe-chip-tier="ds_123"]');
  expect(tierButton?.textContent).toBe("L1");
  await userEvent.click(tierButton!);

  await expect.poll(() => updateDatasetPolicy.mock.calls.length).toBe(1);
  expect(updateDatasetPolicy).toHaveBeenCalledWith(envId, "ds_123", { tier: "L2" });
  expect(screen.container.querySelector('[data-safe-chip-tier="ds_123"]')?.textContent).toBe("L2");

  const detailsButton = screen.container.querySelector('[data-safe-chip-details="ds_123"]');
  await userEvent.click(detailsButton!);
  expect(useSafeDatasetStore.getState().panelOpen).toBe(true);
  expect(useSafeDatasetStore.getState().initialRecordId).toBe("rec_ds_123");

  const removeButton = screen.container.querySelector('[data-safe-chip-remove="ds_123"]');
  await userEvent.click(removeButton!);

  await expect.poll(() => deleteDataset.mock.calls.length).toBe(1);
  expect(deleteDataset).toHaveBeenCalledWith(envId, "ds_123");
  await expect
    .poll(() => useSafeDatasetStore.getState().datasetsByTargetKey[targetKey])
    .toBeUndefined();
});

it("navigates two-level masking records with lazy RAM reveal, expired message, allowlist, and staging approve-commit", async () => {
  const envId = EnvironmentId.make("env-panel");
  const tokenPhone = "{{PHONE_a2b3c4d5e6f7}}";
  const tokenName = "{{NAME_b2c3d4e5f6a7}}";

  const dbRecord: SafeDataAuditRecord = {
    record_id: "rec_db",
    created_at: "2026-12-03T11:20:00Z",
    updated_at: "2026-12-03T11:20:00Z",
    source: "mysql",
    agent: "claude",
    target_name: "crm.customers",
    summary: "Masked 2 sensitive values in SELECT",
    tier: "L2",
    policy_version: "p1",
    status: "masked",
    category_counts: { PHONE: 1, NAME: 1 },
    total_masked_count: 2,
    steps: [],
    detections: [],
    metadata: {},
    dataset_id: null,
    connection_id: "crm",
    staging_id: null,
    export_id: null,
    browse_id: null,
  };

  const xlsxStagingRecord: SafeDataAuditRecord = {
    record_id: "rec_xlsx",
    created_at: "2026-12-03T11:25:00Z",
    updated_at: "2026-12-03T11:25:00Z",
    source: "xlsx",
    agent: "claude",
    target_name: "import_march.xlsx",
    summary: "Pending staging stg_9 into warehouse.orders",
    tier: "L2",
    policy_version: "p1",
    status: "pending_review",
    category_counts: { PHONE: 1 },
    total_masked_count: 1,
    steps: [],
    detections: [],
    metadata: {},
    dataset_id: "ds_import",
    connection_id: "warehouse",
    staging_id: "stg_9",
    export_id: null,
    browse_id: null,
  };

  const dbDetail: SafeDataRecordDetailResponse = {
    ...dbRecord,
    detections: [
      {
        token: tokenPhone,
        category: "PHONE",
        count: 1,
        detector: "regex_cn_phone",
        locations: [{ table: "customers", row: 1, col: "mobile" }],
        allowed: false,
      },
      {
        token: tokenName,
        category: "NAME",
        count: 1,
        detector: "ner_zh_name",
        locations: [{ table: "customers", row: 1, col: "contact" }],
        allowed: false,
      },
    ],
    steps: [
      { step: 1, label: "Read DB", detail: "Read-only transaction", status: "done" },
      { step: 2, label: "Detect", detail: "2 fields flagged", status: "done" },
    ],
    metadata: {
      sql: "SELECT contact, mobile FROM customers LIMIT 1",
      row_count: 1,
    },
    diffBlocks: [
      {
        row: 1,
        fields: [
          { column: "contact", token: tokenName, masked: tokenName },
          { column: "mobile", token: tokenPhone, masked: tokenPhone },
        ],
      },
    ],
    staging: null,
    memoryOnlyNotice: "",
    prevRecordId: null,
    nextRecordId: "rec_xlsx",
  };

  const xlsxDetail: SafeDataRecordDetailResponse = {
    ...xlsxStagingRecord,
    updated_at: "2026-12-03T11:25:00Z",
    detections: [],
    steps: [
      { step: 1, label: "Stage", detail: "3 rows staged", status: "done" },
      { step: 2, label: "Review", detail: "Awaiting human approval", status: "pending" },
    ],
    metadata: { row_count: 3 },
    diffBlocks: [],
    staging: {
      staging_id: "stg_9",
      dataset_id: "ds_import",
      status: "pending_review",
      target_connection: "warehouse",
      target_table: "orders",
      staging_hash: "deadbeef12345678",
      commit_id: "commit_stg_9",
      write_mode: "insert",
      stats: {},
      sdc_error_clusters: [],
      commit_result: null,
      audit_record_id: "rec_xlsx",
      created_at: "2026-12-03T11:25:00Z",
      committed_at: null,
    },
    memoryOnlyNotice: "",
    prevRecordId: "rec_db",
    nextRecordId: null,
  };

  const stagingDiff: SafeDataStagingDiffResponse = {
    staging_id: "stg_9",
    stagingId: "stg_9",
    dataset_id: "ds_import",
    staging_hash: "deadbeef12345678",
    stagingHash: "deadbeef12345678",
    commit_id: "commit_stg_9",
    commitId: "commit_stg_9",
    write_mode: "insert",
    status: "pending_review",
    target_connection: "warehouse",
    target_table: "orders",
    stats: {},
    sdc_error_clusters: [],
    commit_result: null,
    audit_record_id: "rec_xlsx",
    created_at: "2026-12-03T11:25:00Z",
    committed_at: null,
    totalRows: 1,
    offset: 0,
    limit: 50,
    columns: ["order_no", "amount"],
    rows: [
      {
        index: 0,
        operation: "INSERT",
        rawRow: { 备注: "客户原始订单 ORD-1001" },
        stagedRow: { order_no: "ORD-1001", amount: "4200" },
      },
    ],
  };

  const pendingReveal = Promise.withResolvers<SafeDataRecordRevealResponse>();
  const pendingStaging = Promise.withResolvers<SafeDataStagingDiffResponse>();
  let holdReveal = false;
  const revealRecord = vi.fn().mockImplementation(async (_envId, _recId, body) => {
    if (holdReveal) return pendingReveal.promise;
    if (body.token === tokenPhone) {
      return {
        available: true,
        token: tokenPhone,
        kind: "PHONE",
        plaintext: "13800138000",
        reason: null,
      };
    }
    return {
      available: false,
      token: tokenName,
      kind: "NAME",
      plaintext: null,
      reason: "expired_or_restarted",
    };
  });

  const allowRecord = vi.fn().mockResolvedValue({
    ok: true,
    record: {
      ...dbRecord,
      detections: [
        {
          token: tokenPhone,
          category: "PHONE",
          count: 1,
          detector: "regex_cn_phone",
          locations: [{ table: "customers", row: 1, col: "mobile" }],
          allowed: true,
        },
        {
          token: tokenName,
          category: "NAME",
          count: 1,
          detector: "ner_zh_name",
          locations: [{ table: "customers", row: 1, col: "contact" }],
          allowed: false,
        },
      ],
    },
  });
  const approveCommitStaging = vi.fn().mockResolvedValue({
    ok: true,
    commitId: "commit_stg_9",
    stagingId: "stg_9",
    stagingHash: "deadbeef12345678",
    rowsAffected: 1,
    alreadyCommitted: false,
  });

  using _mocks = usingSafeDataMocks({
    listRecords: vi
      .fn()
      .mockResolvedValue({ records: [xlsxStagingRecord, dbRecord], total: 2, source: "all" }),
    getRecord: vi
      .fn()
      .mockImplementation(async (_envId, recordId) =>
        recordId === "rec_db" ? dbDetail : xlsxDetail,
      ),
    previewDataset: vi.fn().mockResolvedValue({
      datasetId: "ds_import",
      filename: "import_march.xlsx",
      tier: "L2",
      allowlist: [],
      customTerms: [],
      sheets: [],
    }),
    getStagingDiff: vi.fn(() => pendingStaging.promise),
    revealRecord,
    allowRecord,
    approveCommitStaging,
  });

  await using screen = await render(<MaskingRecordsPanel environmentId={envId} />);

  await expect.element(screen.getByText("crm.customers")).toBeInTheDocument();
  await expect.element(screen.getByText("import_march.xlsx")).toBeInTheDocument();

  await userEvent.click(screen.container.querySelector('[data-safe-source-filter="xlsx"]')!);
  expect(screen.container.querySelector('[data-safe-record-row="rec_db"]')).toBeNull();
  expect(screen.container.querySelector('[data-safe-record-row="rec_xlsx"]')).not.toBeNull();

  await userEvent.click(screen.container.querySelector('[data-safe-source-filter="all"]')!);
  await userEvent.click(screen.container.querySelector('[data-safe-record-row="rec_db"]')!);

  await expect.element(screen.getByText("How it was masked")).toBeInTheDocument();
  expect(revealRecord).not.toHaveBeenCalled();

  await userEvent.click(
    screen.container.querySelector(`[data-safe-detection-card="${tokenPhone}"]`)!,
  );
  await expect.element(screen.getByText("13800138000").first()).toBeInTheDocument();

  await userEvent.click(
    screen.container.querySelector(`[data-safe-detection-card="${tokenName}"]`)!,
  );
  await expect.element(screen.getByText("Original value expired").first()).toBeInTheDocument();

  await userEvent.click(
    screen.container.querySelector(`[data-safe-detection-card="${tokenPhone}"]`)!,
  );
  await userEvent.click(
    screen.container.querySelector(`[data-safe-allow-toggle="${tokenPhone}"]`)!,
  );
  await expect.poll(() => allowRecord.mock.calls.length).toBe(1);
  expect(allowRecord).toHaveBeenCalledWith(
    envId,
    "rec_db",
    { token: tokenPhone, allowed: true },
    expect.any(AbortSignal),
  );

  await userEvent.click(screen.container.querySelector('[data-safe-detail-next="true"]')!);
  await expect.element(screen.getByText("Awaiting human approval")).toBeInTheDocument();
  await expect.element(screen.getByText("ORD-1001")).not.toBeInTheDocument();
  await act(() => pendingStaging.resolve(stagingDiff));
  await expect.element(screen.getByText("ORD-1001")).toBeInTheDocument();
  await expect.element(screen.getByText(/客户原始订单 ORD-1001/)).toBeInTheDocument();

  await userEvent.click(screen.container.querySelector('[data-safe-staging-approve="true"]')!);
  await expect.poll(() => approveCommitStaging.mock.calls.length).toBe(1);
  expect(approveCommitStaging).toHaveBeenCalledWith(
    envId,
    "stg_9",
    expect.objectContaining({
      staging_hash: "deadbeef12345678",
      commit_id: expect.any(String),
    }),
    expect.any(AbortSignal),
  );

  await expect.element(page.getByText("Committed rows")).not.toBeInTheDocument();
  await screen.rerender(<MaskingRecordsPanel environmentId={envId} initialRecordId="rec_db" />);
  await expect.element(screen.getByText("How it was masked")).toBeInTheDocument();
  await userEvent.click(
    screen.container.querySelector(`[data-safe-detection-card="${tokenPhone}"]`)!,
  );
  await expect.element(screen.getByText("13800138000").first()).toBeInTheDocument();

  holdReveal = true;
  await userEvent.click(
    screen.container.querySelector(`[data-safe-detection-card="${tokenName}"]`)!,
  );
  const oldSignal = revealRecord.mock.lastCall?.[3] as AbortSignal;
  expect(oldSignal.aborted).toBe(false);
  const otherEnvironment = EnvironmentId.make("env-other-with-same-record");
  await screen.rerender(
    <MaskingRecordsPanel environmentId={otherEnvironment} initialRecordId="rec_db" />,
  );
  await expect.poll(() => oldSignal.aborted).toBe(true);
  await expect.element(screen.getByText("How it was masked")).toBeInTheDocument();
  await expect.element(screen.getByText("13800138000")).not.toBeInTheDocument();
  await act(() =>
    pendingReveal.resolve({
      available: true,
      token: tokenName,
      kind: "NAME",
      plaintext: "Old environment only",
      reason: null,
    }),
  );
  await expect.element(screen.getByText("Old environment only")).not.toBeInTheDocument();
});

it("cancels an obsolete list request and preserves the newer record count", async () => {
  const oldEnvironment = EnvironmentId.make("env-old-list");
  const newEnvironment = EnvironmentId.make("env-new-list");
  const pending = Promise.withResolvers<Awaited<ReturnType<SafeDataClient["listRecords"]>>>();
  const listRecords = vi.fn<SafeDataClient["listRecords"]>((environmentId) =>
    environmentId === oldEnvironment
      ? pending.promise
      : Promise.resolve({ records: [], total: 0, source: "all" }),
  );
  using _mocks = usingSafeDataMocks({ listRecords });
  await using screen = await render(<MaskingRecordsPanel environmentId={oldEnvironment} />);
  await expect.poll(() => listRecords.mock.calls.length).toBe(1);
  const oldSignal = listRecords.mock.calls[0]?.[2];
  expect(oldSignal?.aborted).toBe(false);
  await screen.rerender(<MaskingRecordsPanel environmentId={newEnvironment} />);
  await expect.poll(() => oldSignal?.aborted).toBe(true);
  await expect
    .poll(() => useSafeDatasetStore.getState().recordCountByEnvironmentId[newEnvironment])
    .toBe(0);
  useSafeDatasetStore.getState().setRecordCount(oldEnvironment, 7);
  await act(() => pending.resolve({ records: [], total: 0, source: "all" }));
  expect(useSafeDatasetStore.getState().recordCountByEnvironmentId[oldEnvironment]).toBe(7);
});

it("routes .xlsx to SafeData vault, keeps .xlsx.txt ordinary, and enforces fail-closed on outage in useComposerAttachmentIntake", async () => {
  const envId = EnvironmentId.make("env-intake-shield");
  const targetKey = DraftId.make("safe-intake-draft");
  const uploadDataset = vi
    .fn()
    .mockResolvedValueOnce({
      datasetId: "ds_safe_drop",
      filename: "drop.xlsx",
      totalRows: 12,
      tier: "L1",
      sheets: ["Sheet1"],
      columns: { Sheet1: ["name"] },
      formula_warnings: [],
      audit_record_id: "rec_drop",
      created_at: "2026-12-03T12:00:00Z",
    })
    .mockRejectedValueOnce(
      new SafeDataApiError({
        status: 503,
        code: "safe_data_daemon_unreachable",
        reason: "Daemon offline",
      }),
    );
  const recordIntercept = vi.fn().mockResolvedValue({ ok: true, record_id: "rec_block" });

  using _mocks = usingSafeDataMocks({ uploadDataset, recordIntercept });

  const addComposerFilesToDraft = vi.fn((_files: ReadonlyArray<ComposerFileAttachment>) => ({
    addedIds: [] as string[],
    committedIds: [] as string[],
  }));
  const setThreadError = vi.fn();
  let intakeHandle!: ReturnType<typeof useComposerAttachmentIntake>;

  function IntakeHarness() {
    const intake = useComposerAttachmentIntake({
      environmentId: envId,
      indirectUploadRoute: null,
      safeData: { enabled: true, defaultTier: "L1", blockProtectedSpreadsheets: true },
      activeThreadId: ThreadId.make("thread-intake"),
      activePendingProgress: null,
      activePendingIsResponding: false,
      pendingUserInputs: [],
      supportsQuestionAttachments: false,
      isLiteralPendingAnswer: false,
      projectSelectionRequired: false,
      questionAttachmentTarget: null,
      attachmentTargetKey: targetKey,
      attachmentDraftTarget: targetKey,
      fileStagingLimit: 1024 * 1024,
      promptRef: { current: "" },
      composerImagesRef: { current: [] },
      composerFilesRef: { current: [] },
      composerEditorRef: { current: null },
      isRevertingCheckpointRef: { current: false },
      setThreadError,
      countReservedAttachments: () => 0,
      addComposerImage: () => [],
      addComposerImagesToDraft: () => [],
      addComposerFilesToDraft,
      removeComposerImageFromDraft: () => undefined,
      insertAttachmentReferences: () => false,
    });
    useEffect(() => {
      intakeHandle = intake;
    });
    return null;
  }

  await using _screen = await render(<IntakeHarness />);

  const xlsxFile = new File(["pk"], "drop.xlsx");
  const ordinaryTxt = new File(["note"], "drop.xlsx.txt", { type: "text/plain" });
  const xlsFile = new File(["legacy"], "legacy.xls");

  await act(async () => {
    await intakeHandle.addComposerAttachments([xlsxFile, ordinaryTxt, xlsFile]);
  });

  expect(uploadDataset).toHaveBeenCalledTimes(1);
  expect(recordIntercept).toHaveBeenCalledTimes(1);
  expect(addComposerFilesToDraft).toHaveBeenCalledTimes(1);
  const addedFiles = addComposerFilesToDraft.mock.calls[0]?.[0] ?? [];
  expect(addedFiles.map((f) => f.name)).toEqual(["drop.xlsx.txt"]);
  expect(useSafeDatasetStore.getState().datasetsByTargetKey[targetKey]).toHaveLength(1);

  await act(async () => {
    await intakeHandle.addComposerAttachments([new File(["pk2"], "fail.xlsx")]);
  });
  expect(uploadDataset).toHaveBeenCalledTimes(2);
  expect(addComposerFilesToDraft).toHaveBeenCalledTimes(1);
  expect(setThreadError).toHaveBeenLastCalledWith(
    ThreadId.make("thread-intake"),
    expect.stringContaining("fail-closed"),
  );
});

it("blocks staging approval on diff failure and never reports rollback when post-commit refresh fails", async () => {
  const envId = EnvironmentId.make("env-staging-guards");
  const stagingRecord: SafeDataAuditRecord = {
    record_id: "rec_stg_guard",
    created_at: "2026-12-03T12:00:00Z",
    updated_at: "2026-12-03T12:00:00Z",
    source: "xlsx",
    agent: "claude",
    target_name: "payroll_diff.xlsx",
    summary: "Pending staging stg_guard into warehouse.payroll",
    tier: "L2",
    policy_version: "p1",
    status: "pending_review",
    category_counts: {},
    total_masked_count: 0,
    steps: [],
    detections: [],
    metadata: { row_count: 1 },
    dataset_id: "ds_guard",
    connection_id: "warehouse",
    staging_id: "stg_guard",
    export_id: null,
    browse_id: null,
  };
  const stagingDetail: SafeDataRecordDetailResponse = {
    ...stagingRecord,
    diffBlocks: [],
    staging: {
      staging_id: "stg_guard",
      dataset_id: "ds_guard",
      status: "pending_review",
      target_connection: "warehouse",
      target_table: "payroll",
      staging_hash: "cafebabe00112233",
      commit_id: "commit_stg_guard",
      write_mode: "insert",
      stats: {},
      sdc_error_clusters: [],
      commit_result: null,
      audit_record_id: "rec_stg_guard",
      created_at: "2026-12-03T12:00:00Z",
      committed_at: null,
    },
    memoryOnlyNotice: "",
    prevRecordId: null,
    nextRecordId: null,
  };
  const stagingDiff: SafeDataStagingDiffResponse = {
    staging_id: "stg_guard",
    stagingId: "stg_guard",
    dataset_id: "ds_guard",
    staging_hash: "cafebabe00112233",
    stagingHash: "cafebabe00112233",
    commit_id: "commit_stg_guard",
    commitId: "commit_stg_guard",
    write_mode: "insert",
    status: "pending_review",
    target_connection: "warehouse",
    target_table: "payroll",
    stats: {},
    sdc_error_clusters: [],
    commit_result: null,
    audit_record_id: "rec_stg_guard",
    created_at: "2026-12-03T12:00:00Z",
    committed_at: null,
    totalRows: 1,
    offset: 0,
    limit: 50,
    columns: ["employee_id", "amount"],
    rows: [
      {
        index: 0,
        operation: "INSERT",
        rawRow: { 员工编号: "EMP-99", 实发: "12000" },
        stagedRow: { employee_id: "EMP-99", amount: "12000" },
      },
    ],
  };

  {
    const approveCommitStaging = vi.fn();
    using _mocks = usingSafeDataMocks({
      listRecords: vi.fn().mockResolvedValue({ records: [stagingRecord], total: 1, source: "all" }),
      getRecord: vi.fn().mockResolvedValue(stagingDetail),
      previewDataset: vi.fn().mockResolvedValue({
        datasetId: "ds_guard",
        filename: "payroll_diff.xlsx",
        tier: "L2",
        allowlist: [],
        customTerms: [],
        sheets: [],
      }),
      getStagingDiff: vi.fn().mockRejectedValue(
        new SafeDataApiError({
          status: 503,
          code: "staging_diff_unavailable",
          reason: "Vault database unavailable",
        }),
      ),
      approveCommitStaging,
    });

    await using screen = await render(
      <MaskingRecordsPanel environmentId={envId} initialRecordId="rec_stg_guard" />,
    );
    await expect.element(screen.getByText(/Vault database unavailable/)).toBeInTheDocument();
    const approveBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-safe-staging-approve="true"]',
    );
    expect(approveBtn).not.toBeNull();
    expect(approveBtn?.disabled).toBe(true);
    expect(approveCommitStaging).not.toHaveBeenCalled();
  }

  {
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      const getRecord = vi
        .fn()
        .mockResolvedValueOnce(stagingDetail)
        .mockRejectedValueOnce(new Error("Transient refresh disconnect"));
      const approveCommitStaging = vi.fn().mockResolvedValue({
        ok: true,
        commitId: "commit_stg_guard",
        stagingId: "stg_guard",
        stagingHash: "cafebabe00112233",
        rowsAffected: 1,
        alreadyCommitted: false,
      });
      using _mocks = usingSafeDataMocks({
        listRecords: vi
          .fn()
          .mockResolvedValue({ records: [stagingRecord], total: 1, source: "all" }),
        getRecord,
        previewDataset: vi.fn().mockResolvedValue({
          datasetId: "ds_guard",
          filename: "payroll_diff.xlsx",
          tier: "L2",
          allowlist: [],
          customTerms: [],
          sheets: [],
        }),
        getStagingDiff: vi.fn().mockResolvedValue(stagingDiff),
        approveCommitStaging,
      });

      await using screen = await render(
        <MaskingRecordsPanel environmentId={envId} initialRecordId="rec_stg_guard" />,
      );
      await expect.element(screen.getByText("EMP-99")).toBeInTheDocument();
      await userEvent.click(screen.container.querySelector('[data-safe-staging-approve="true"]')!);

      await expect.element(screen.getByText("Atomically committed 1 rows")).toBeInTheDocument();
      await expect.poll(() => toastSpy.mock.calls.length).toBe(1);
      const titles = toastSpy.mock.calls.map((call) => String(call[0]?.title ?? ""));
      expect(titles).toContain("Committed, but details failed to refresh");
      expect(titles).not.toContain("Staging commit failed (rolled back)");
    } finally {
      toastSpy.mockRestore();
    }
  }
});

it("auto-loads local plaintext table for xlsx_browse records and renders 0 bytes egress", async () => {
  const envId = EnvironmentId.make("env-xlsx-browse");
  const browseRecord: SafeDataAuditRecord = {
    record_id: "rec_xlsx_brw",
    source: "xlsx",
    dataset_id: "ds_billing",
    connection_id: null,
    staging_id: null,
    export_id: null,
    browse_id: "brw_billing_1",
    target_name: "billing.xlsx · xlsx_browse",
    agent: "antigravity",
    policy_version: "v3.2.0",
    tier: "L2",
    status: "browsed",
    summary: "xlsx_browse · 2 行 · 0 字节出网",
    created_at: "2026-12-04T12:00:00Z",
    updated_at: "2026-12-04T12:00:00Z",
    steps: [
      { step: 1, label: "Local read-only query", detail: "billing.xlsx · 2 rows", status: "done" },
      { step: 2, label: "Full isolation", detail: "0 bytes sent to model", status: "done" },
    ],
    total_masked_count: 0,
    category_counts: {},
    detections: [],
    metadata: {
      tool: "xlsx_browse",
      sql: 'SELECT "apiKey", SUM("用量") FROM raw_Usage GROUP BY 1',
      row_count: 2,
    },
  };

  const browseDetail: SafeDataRecordDetailResponse = {
    ...browseRecord,
    diffBlocks: [],
    prevRecordId: null,
    nextRecordId: null,
    staging: null,
    memoryOnlyNotice: "Original values live only in RAM on this machine.",
  };

  const viewBrowseJson = vi.fn().mockResolvedValue({
    browseId: "brw_billing_1",
    connection: "billing.xlsx (ds_billing)",
    sql: 'SELECT "apiKey", SUM("用量") FROM raw_Usage GROUP BY 1',
    columns: ["api_key", "total_usage"],
    rows: [
      ["sk-live-top-key-0001", 400000],
      ["sk-live-second-key-0002", 80000],
    ],
    rowCount: 2,
    durationMs: 6,
    createdAt: "2026-12-04T12:00:00Z",
  });

  using _mocks = usingSafeDataMocks({
    listRecords: vi.fn().mockResolvedValue({ records: [browseRecord], total: 1, source: "all" }),
    getRecord: vi.fn().mockResolvedValue(browseDetail),
    viewBrowseJson,
  });

  await using screen = await render(<MaskingRecordsPanel environmentId={envId} />);

  await expect.element(screen.getByText("0 bytes egress")).toBeInTheDocument();

  await userEvent.click(screen.container.querySelector('[data-safe-record-row="rec_xlsx_brw"]')!);
  await expect.element(screen.getByText("sk-live-top-key-0001")).toBeInTheDocument();
  await expect.element(screen.getByText("400000")).toBeInTheDocument();
  await expect.element(screen.getByText("Read-only DuckDB SQL · local Vault")).toBeInTheDocument();
  expect(viewBrowseJson).toHaveBeenCalledWith(envId, "brw_billing_1", expect.any(AbortSignal));
});
