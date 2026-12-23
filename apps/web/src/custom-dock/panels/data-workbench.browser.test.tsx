import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type SafeDataAuditRecord,
  type SafeDataConnectionSummary,
  type SafeDataConnectionsListResponse,
  type SafeDataDatasetSummary,
} from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setSafeDataClientForTests, type SafeDataClient } from "../../safe-xlsx/api";
import { useSafeDatasetStore } from "../../safe-xlsx/store";
import {
  createDataWorkbenchTask,
  dataWorkbenchProjectKey,
  deleteDataWorkbenchTask,
  listDataWorkbenchTasks,
  saveDataWorkbenchTask,
} from "../core/dataWorkbenchStore";
import { mapWslWindowsPath } from "../core/environmentPassport";
import type { CustomDockThreadSnapshot } from "../host/types";
import { DataWorkbenchBody, type EnvironmentPassport } from "./data-workbench";

const ENVIRONMENT = EnvironmentId.make("env-data-workbench");
const THREAD = ThreadId.make("thread-data-workbench");
const SCOPE = scopeThreadRef(ENVIRONMENT, THREAD);
const PROJECT_KEY = dataWorkbenchProjectKey(ENVIRONMENT, "/mnt/c/work/render");
const READ_ONLY_CONNECTION: SafeDataConnectionSummary = {
  name: "zjsf-readonly",
  dialect: "mysql",
  hasWriteCredential: false,
};
const PAYROLL_DATASET: SafeDataDatasetSummary = {
  dataset_id: "ds_payroll",
  datasetId: "ds_payroll",
  filename: "payroll.xlsx",
  tier: "L1",
  mode: "L1",
  sheets: [],
  sensitive_columns: {},
  allowlist: [],
  custom_terms: [],
  total_rows: 88,
  totalRows: 88,
  formula_warnings: [],
  audit_record_id: null,
  created_at: "2026-12-03T12:00:00Z",
  updated_at: "2026-12-03T12:00:00Z",
};
const CUSTOMER_RECORD: SafeDataAuditRecord = {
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
  category_counts: { PHONE: 2 },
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
const SNAPSHOT: CustomDockThreadSnapshot = {
  threadMeta: { environmentId: ENVIRONMENT, threadId: THREAD },
  contextWindow: null,
  currentRun: null,
  recentRuns: [],
  plans: {
    todoStatus: "not_provided",
    steps: [],
    overallPercent: 0,
    referenceEtaMs: null,
    proposedPlan: null,
  },
  activity: {
    phase: "idle",
    changedPaths: ["apps/server/src/pay.ts", "apps/web/src/Pay.tsx"],
    subagents: [],
    childLinks: [],
    verification: "unknown",
  },
};
const PASSPORT: EnvironmentPassport = {
  projectTitle: "render",
  environmentLabel: "Render scenarios",
  branch: "main",
  worktreePath: null,
  pathMap: mapWslWindowsPath("/mnt/c/work/render"),
  runningTerminalCount: 0,
};

function workbench(props: Partial<ComponentProps<typeof DataWorkbenchBody>> = {}) {
  return (
    <DataWorkbenchBody
      scope={SCOPE}
      snapshot={SNAPSHOT}
      safeDataEnabled
      projectKey={PROJECT_KEY}
      passport={PASSPORT}
      {...props}
    />
  );
}

function usingSafeDataMocks(overrides: Partial<SafeDataClient>): Disposable {
  const unexpected = () => Promise.reject(new Error("Unexpected safeDataApi call"));
  __setSafeDataClientForTests({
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
  });
  return {
    [Symbol.dispose]: () => {
      __setSafeDataClientForTests(null);
      useSafeDatasetStore.setState({ recordCountByEnvironmentId: {} });
    },
  };
}

function ownProjectTasks(): Disposable {
  const clear = () => {
    for (const task of listDataWorkbenchTasks(PROJECT_KEY)) deleteDataWorkbenchTask(task.id);
  };
  clear();
  return { [Symbol.dispose]: clear };
}

function composerPrompt() {
  return useComposerDraftStore.getState().getComposerDraft(SCOPE)?.prompt ?? "";
}

it("keeps database tasks locked while SafeData has no connection, and unlocks them once a read-only one loads", async () => {
  let connections: ReadonlyArray<SafeDataConnectionSummary> = [];
  const firstRead = Promise.withResolvers<SafeDataConnectionsListResponse>();
  const listConnections = vi
    .fn<SafeDataClient["listConnections"]>()
    .mockImplementationOnce(() => firstRead.promise)
    .mockImplementation(async () => ({ connections }));
  using _mocks = usingSafeDataMocks({
    listConnections,
    listDatasets: vi.fn().mockResolvedValue({ datasets: [] }),
  });
  using _tasks = ownProjectTasks();
  saveDataWorkbenchTask(
    createDataWorkbenchTask(PROJECT_KEY, {
      source: "db",
      connection: READ_ONLY_CONNECTION.name,
      title: "Paid orders",
      filterSummary: "status = 'PAID'; created_at >= '2026-01-01'",
    }),
  );
  using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();

  await using screen = await render(workbench());
  await expect.element(screen.getByText("Full stack")).toBeVisible();
  await expect.element(screen.getByText("1 backend · 1 frontend · 0 other")).toBeVisible();
  await expect.element(screen.getByText("Render scenarios")).toBeVisible();
  await screen.getByRole("button", { name: "Copy Windows path" }).click();
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith("C:\\work\\render");

  const requery = screen.getByRole("button", { name: "Fill re-query prompt" });
  const safeExport = screen.getByRole("button", { name: "Fill safe export prompt" });
  await expect.element(requery).toBeDisabled();
  await expect.element(safeExport).toBeDisabled();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(listConnections).toHaveBeenCalledWith(ENVIRONMENT, expect.any(AbortSignal));

  await act(() => firstRead.resolve({ connections: [] }));
  const warning = screen.getByRole("alert");
  await expect
    .element(warning.getByText("Safe Data is on, but 0 database connections are configured"))
    .toBeVisible();
  await expect.element(warning.getByText(/NO_CONNECTIONS_CONFIGURED/)).toBeVisible();
  await expect.element(requery).toBeDisabled();
  const template = screen.getByText(/read_dsn: "mysql:\/\/READONLY_USER:PASSWORD@/);
  await expect.element(template).not.toBeVisible();
  await screen.getByText("Read-only YAML template").click();
  await expect.element(template).toBeVisible();
  await expect
    .element(screen.getByText("Do not reuse the MySQL MCP credentials.", { exact: false }))
    .toBeVisible();

  connections = [READ_ONLY_CONNECTION];
  await screen.getByRole("button", { name: "Refresh /connections" }).click();
  await expect.element(screen.getByText("zjsf-readonly · mysql")).toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(requery).toBeEnabled();
  await expect.element(safeExport).toBeEnabled();

  await safeExport.click();
  expect(composerPrompt()).toContain('db_query_masked with connection "zjsf-readonly"');
  expect(composerPrompt()).toContain("created_at >= '2026-01-01'");
  expect(composerPrompt()).toContain("db_export_xlsx with the same connection and SQL");

  await screen.getByRole("button", { name: "Delete task" }).click();
  await expect.element(requery).not.toBeInTheDocument();
  expect(listDataWorkbenchTasks(PROJECT_KEY)).toEqual([]);
});

it("creates a spreadsheet task from a vault dataset and opens the shared masking audit", async () => {
  const listRecords = vi
    .fn()
    .mockResolvedValue({ records: [CUSTOMER_RECORD], total: 1, source: "all" });
  using _mocks = usingSafeDataMocks({
    listConnections: vi.fn().mockResolvedValue({ connections: [] }),
    listDatasets: vi.fn().mockResolvedValue({ datasets: [PAYROLL_DATASET] }),
    listRecords,
  });
  using _tasks = ownProjectTasks();

  await using screen = await render(workbench());
  await expect
    .element(screen.getByText("Safe Data is on, but 0 database connections are configured"))
    .toBeVisible();

  await screen.getByRole("button", { name: "Create task" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Spreadsheet" }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.type(screen.getByRole("textbox", { name: "Filter scope" }), "amount > 0");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(screen.getByRole("heading", { name: "payroll.xlsx" })).toBeVisible();
  await expect.element(screen.getByText("amount > 0")).toBeVisible();
  expect(listDataWorkbenchTasks(PROJECT_KEY)[0]).toMatchObject({
    source: "xlsx",
    datasetId: "ds_payroll",
    connection: null,
    filterSummary: "amount > 0",
  });

  const requery = screen.getByRole("button", { name: "Fill re-query prompt" });
  await expect.element(requery).toBeEnabled();
  await requery.click();
  expect(composerPrompt()).toContain('xlsx_browse with dataset_id "ds_payroll"');

  await screen.getByRole("tab", { name: "Masking audit" }).click();
  await expect.element(screen.getByRole("heading", { name: "Masking records" })).toBeVisible();
  await expect.element(screen.getByText("crm.customers")).toBeVisible();
  expect(listRecords).toHaveBeenCalledWith(ENVIRONMENT, { limit: 200 }, expect.any(AbortSignal));
});
