import { expect, test } from "vite-plus/test";

import en from "../copy/en.json";
import {
  createDataWorkbenchTask,
  dataWorkbenchProjectKey,
  dataWorkbenchRowCountDelta,
  type DataWorkbenchTask,
  deleteDataWorkbenchTask,
  listDataWorkbenchTasks,
  readDataWorkbenchTasks,
  recordDataWorkbenchRun,
  saveDataWorkbenchTask,
} from "./dataWorkbenchStore";
import {
  buildDataTaskPrompt,
  type DataTaskPromptMode,
  type DataTaskPromptSource,
  deriveReleaseScope,
  mapWslWindowsPath,
} from "./environmentPassport";

const clearTasks = () => {
  for (const task of readDataWorkbenchTasks()) deleteDataWorkbenchTask(task.id);
};

test("deriveReleaseScope splits changed paths by release unit, and an app folder outranks its extension", () => {
  expect(
    deriveReleaseScope([
      "apps/server/src/safeData/SafeDataProxy.ts",
      "./apps/web/src/custom-dock/host/CustomDockHost.tsx",
      "apps/web/config/deploy.yaml",
      "src/main/java/com/acme/Order.java",
      "pom.xml",
      "scripts/legacy.py",
      "apps\\mobile\\src\\Home.tsx",
      "docs/internals/01_architecture.md",
    ]),
  ).toEqual({ kind: "full_stack", backendCount: 4, frontendCount: 3, otherCount: 1 });
  expect(deriveReleaseScope([])).toEqual({
    kind: "none",
    backendCount: 0,
    frontendCount: 0,
    otherCount: 0,
  });
  expect(deriveReleaseScope(["   "]).kind).toBe("none");
  expect(deriveReleaseScope(["packages/contracts/src/safeData.ts"]).kind).toBe("other");
  expect(deriveReleaseScope(["apps/web/src/Home.tsx"]).kind).toBe("frontend_only");
  expect(deriveReleaseScope(["migrations/001_init.sql"]).kind).toBe("backend_only");
});

test("mapWslWindowsPath converts drive mounts both ways and leaves macOS and relative paths alone", () => {
  expect(mapWslWindowsPath("/mnt/c/Users/me/proj")).toEqual({
    wslPath: "/mnt/c/Users/me/proj",
    windowsPath: "C:\\Users\\me\\proj",
    direction: "wsl-to-win",
  });
  expect(mapWslWindowsPath(" C:\\work\\repo ")).toEqual({
    wslPath: "/mnt/c/work/repo",
    windowsPath: "C:\\work\\repo",
    direction: "win-to-wsl",
  });
  expect(mapWslWindowsPath("D:/repo")?.wslPath).toBe("/mnt/d/repo");
  expect(mapWslWindowsPath("/home/me/proj")).toEqual({
    wslPath: "/home/me/proj",
    windowsPath: "\\\\wsl$\\Ubuntu\\home\\me\\proj",
    direction: "posix-wsl",
  });
  expect(mapWslWindowsPath("/mnt/wsl/docker")?.windowsPath).toBe(
    "\\\\wsl$\\Ubuntu\\mnt\\wsl\\docker",
  );
  for (const notWsl of [
    "/Volumes/MAC/Project/ts/t3code",
    "/Users/me/proj",
    "/opt/homebrew/var",
    "/tmp/work",
    "src/main/java",
    "",
    null,
    undefined,
  ]) {
    expect(mapWslWindowsPath(notWsl)).toBeNull();
  }
});

const dbTask: DataTaskPromptSource = {
  title: "Paid orders",
  source: "db",
  connection: "zjsf-readonly",
  datasetId: null,
  filterSummary: "status = 'PAID'",
  maskingNote: "mask mobile",
  promptTemplate: null,
};
const prompt = (task: DataTaskPromptSource, mode: DataTaskPromptMode) =>
  buildDataTaskPrompt(task, { mode, copy: en });

test("buildDataTaskPrompt binds every call to the task's own connection or dataset", () => {
  const query = prompt(dbTask, "query");
  expect(query).toContain('db_schema with connection "zjsf-readonly"');
  expect(query).toContain('db_query_masked with connection "zjsf-readonly"');
  expect(query).toContain("status = 'PAID'");
  expect(query).toContain("Masking note: mask mobile");
  expect(query).toContain("Do not use any other database credential (including the MySQL MCP one)");
  expect(query).not.toContain("db_export_xlsx");
  expect(prompt(dbTask, "export")).toContain("db_export_xlsx with the same connection and SQL");

  const sheet = prompt(
    { ...dbTask, source: "xlsx", connection: null, datasetId: "ds_abc" },
    "query",
  );
  expect(sheet).toContain('xlsx_browse with dataset_id "ds_abc"');
  expect(sheet).not.toContain("db_schema");

  expect(prompt({ ...dbTask, connection: null }, "query")).toBe("");
  expect(prompt({ ...dbTask, source: "xlsx", connection: null, datasetId: null }, "export")).toBe(
    "",
  );
});

test("a saved prompt template replaces the built-in instruction", () => {
  expect(
    prompt({ ...dbTask, promptTemplate: "Run on {connection} with {filter} ({mode})" }, "export"),
  ).toBe("Run on zjsf-readonly with status = 'PAID' (export)");
});

test("data workbench tasks stay with their project and count rows run over run", () => {
  clearTasks();
  const billing = dataWorkbenchProjectKey("env-a", "/work/billing");
  const crm = dataWorkbenchProjectKey("env-a", "/work/crm");

  const task = createDataWorkbenchTask(billing, {
    source: "db",
    connection: "zjsf-readonly",
    title: "Paid orders",
    filterSummary: "status = 'PAID'",
  });
  saveDataWorkbenchTask(task);
  saveDataWorkbenchTask(
    createDataWorkbenchTask(crm, {
      source: "xlsx",
      datasetId: "ds_crm",
      title: "CRM import",
      filterSummary: "",
    }),
  );
  expect(listDataWorkbenchTasks(billing).map((saved) => saved.id)).toEqual([task.id]);
  expect(listDataWorkbenchTasks(crm)[0]).toMatchObject({
    source: "xlsx",
    connection: null,
    datasetId: "ds_crm",
    lastRowCount: null,
  });

  recordDataWorkbenchRun(task.id, { rowCount: 125 });
  recordDataWorkbenchRun(task.id, { rowCount: 128, outputPath: "/vault/exports/paid.xlsx" });
  const rerun = listDataWorkbenchTasks(billing)[0];
  expect(rerun).toMatchObject({
    lastRowCount: 128,
    prevRowCount: 125,
    lastOutputPath: "/vault/exports/paid.xlsx",
  });
  expect(typeof rerun?.lastRunAt).toBe("string");
  expect(dataWorkbenchRowCountDelta(rerun ?? task)).toBe(3);

  saveDataWorkbenchTask({ ...(rerun as DataWorkbenchTask), title: "Paid orders (Q1)" });
  expect(listDataWorkbenchTasks(billing).map((saved) => saved.title)).toEqual(["Paid orders (Q1)"]);

  deleteDataWorkbenchTask(task.id);
  expect(listDataWorkbenchTasks(billing)).toEqual([]);
  expect(listDataWorkbenchTasks(crm)).toHaveLength(1);
  clearTasks();
});
