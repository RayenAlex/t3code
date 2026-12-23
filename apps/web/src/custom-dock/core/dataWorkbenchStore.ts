import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { randomUUID } from "../../lib/utils";

export const DataWorkbenchTaskSchema = Schema.Struct({
  id: Schema.String,
  projectKey: Schema.String,
  title: Schema.String,
  source: Schema.Literals(["db", "xlsx"]),
  connection: Schema.NullOr(Schema.String),
  datasetId: Schema.NullOr(Schema.String),
  filterSummary: Schema.String,
  maskingNote: Schema.String,
  lastRowCount: Schema.NullOr(Schema.Number),
  prevRowCount: Schema.NullOr(Schema.Number),
  lastOutputPath: Schema.NullOr(Schema.String),
  lastRunAt: Schema.NullOr(Schema.String),
  promptTemplate: Schema.NullOr(Schema.String),
});
export type DataWorkbenchTask = typeof DataWorkbenchTaskSchema.Type;

const DataWorkbenchTaskListSchema = Schema.Array(DataWorkbenchTaskSchema);

const STORAGE_KEY = "t3code:custom-dock:data-workbench-tasks:v1";
const EMPTY_TASKS: ReadonlyArray<DataWorkbenchTask> = [];

export type NewDataWorkbenchTaskInput = {
  readonly title: string;
  readonly filterSummary: string;
  readonly maskingNote?: string;
} & (
  | { readonly source: "db"; readonly connection: string }
  | { readonly source: "xlsx"; readonly datasetId: string }
);

export function dataWorkbenchProjectKey(environmentId: string, workspaceRoot: string): string {
  return `${environmentId}:${workspaceRoot}`;
}

export function readDataWorkbenchTasks(): ReadonlyArray<DataWorkbenchTask> {
  return readLocalStorageValue(STORAGE_KEY, EMPTY_TASKS, DataWorkbenchTaskListSchema);
}

export function listDataWorkbenchTasks(projectKey: string): ReadonlyArray<DataWorkbenchTask> {
  return readDataWorkbenchTasks().filter((task) => task.projectKey === projectKey);
}

export function useDataWorkbenchTasks(projectKey: string): ReadonlyArray<DataWorkbenchTask> {
  const [tasks] = useLocalStorage(STORAGE_KEY, EMPTY_TASKS, DataWorkbenchTaskListSchema);
  return tasks.filter((task) => task.projectKey === projectKey);
}

function updateTasks(
  change: (tasks: ReadonlyArray<DataWorkbenchTask>) => ReadonlyArray<DataWorkbenchTask>,
): void {
  writeLocalStorageValue(STORAGE_KEY, change, EMPTY_TASKS, DataWorkbenchTaskListSchema);
}

export function createDataWorkbenchTask(
  projectKey: string,
  input: NewDataWorkbenchTaskInput,
): DataWorkbenchTask {
  return {
    id: randomUUID(),
    projectKey,
    title: input.title,
    source: input.source,
    connection: input.source === "db" ? input.connection : null,
    datasetId: input.source === "xlsx" ? input.datasetId : null,
    filterSummary: input.filterSummary,
    maskingNote: input.maskingNote ?? "",
    lastRowCount: null,
    prevRowCount: null,
    lastOutputPath: null,
    lastRunAt: null,
    promptTemplate: null,
  };
}

export function saveDataWorkbenchTask(task: DataWorkbenchTask): void {
  updateTasks((tasks) => {
    const index = tasks.findIndex((existing) => existing.id === task.id);
    return index === -1
      ? [...tasks, task]
      : tasks.map((existing, position) => (position === index ? task : existing));
  });
}

export function deleteDataWorkbenchTask(taskId: string): void {
  updateTasks((tasks) => tasks.filter((task) => task.id !== taskId));
}

export interface DataWorkbenchRunRecord {
  readonly rowCount: number;
  readonly outputPath?: string | null;
}

export function recordDataWorkbenchRun(taskId: string, run: DataWorkbenchRunRecord): void {
  updateTasks((tasks) =>
    tasks.map((task) =>
      task.id === taskId
        ? {
            ...task,
            prevRowCount: task.lastRowCount,
            lastRowCount: run.rowCount,
            lastRunAt: new Date().toISOString(),
            ...(run.outputPath === undefined ? {} : { lastOutputPath: run.outputPath }),
          }
        : task,
    ),
  );
}

export function dataWorkbenchRowCountDelta(
  task: Pick<DataWorkbenchTask, "lastRowCount" | "prevRowCount">,
): number | null {
  return task.lastRowCount !== null && task.prevRowCount !== null
    ? task.lastRowCount - task.prevRowCount
    : null;
}
