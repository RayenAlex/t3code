import type en from "../copy/en.json";
import type { DataWorkbenchTask } from "./dataWorkbenchStore";

export type ReleaseScopeKind = "none" | "backend_only" | "frontend_only" | "full_stack" | "other";

export interface ReleaseScope {
  readonly kind: ReleaseScopeKind;
  readonly backendCount: number;
  readonly frontendCount: number;
  readonly otherCount: number;
}

type PathClass = "backend" | "frontend" | "other";

const BACKEND_APP_DIRECTORIES = ["/apps/server/", "/src/main/java/"] as const;
const FRONTEND_APP_DIRECTORIES = ["/apps/web/", "/apps/mobile/", "/apps/mobile-nitro/"] as const;
const BACKEND_FILE_NAMES = ["/pom.xml"] as const;
const BACKEND_EXTENSIONS = [".java", ".py", ".go", ".sql", ".yml", ".yaml"] as const;
const FRONTEND_EXTENSIONS = [".tsx", ".jsx", ".css", ".vue", ".html"] as const;

function normalizePath(rawPath: string): string {
  return `/${rawPath.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase()}`;
}

function appArea(path: string): PathClass | null {
  if (BACKEND_APP_DIRECTORIES.some((directory) => path.includes(directory))) return "backend";
  if (FRONTEND_APP_DIRECTORIES.some((directory) => path.includes(directory))) return "frontend";
  return null;
}

function fileType(path: string): PathClass | null {
  if (BACKEND_FILE_NAMES.some((file) => path === file || path.endsWith(file))) return "backend";
  if (BACKEND_EXTENSIONS.some((extension) => path.endsWith(extension))) return "backend";
  if (FRONTEND_EXTENSIONS.some((extension) => path.endsWith(extension))) return "frontend";
  return null;
}

function classifyPath(rawPath: string): PathClass {
  const path = normalizePath(rawPath);
  return appArea(path) ?? fileType(path) ?? "other";
}

export function deriveReleaseScope(changedPaths: readonly string[]): ReleaseScope {
  let backendCount = 0;
  let frontendCount = 0;
  let otherCount = 0;
  for (const rawPath of changedPaths) {
    if (rawPath.trim() === "") continue;
    const pathClass = classifyPath(rawPath);
    if (pathClass === "backend") backendCount += 1;
    else if (pathClass === "frontend") frontendCount += 1;
    else otherCount += 1;
  }
  const kind: ReleaseScopeKind =
    backendCount > 0 && frontendCount > 0
      ? "full_stack"
      : backendCount > 0
        ? "backend_only"
        : frontendCount > 0
          ? "frontend_only"
          : otherCount > 0
            ? "other"
            : "none";
  return { kind, backendCount, frontendCount, otherCount };
}

export interface WslWindowsPathMap {
  readonly wslPath: string;
  readonly windowsPath: string;
  readonly direction: "wsl-to-win" | "win-to-wsl" | "posix-wsl";
}

const WSL_DRIVE_PATH = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;
const WINDOWS_DRIVE_PATH = /^([a-zA-Z]):[\\/](.*)$/;
const WSL_POSIX_PREFIXES = ["/home/", "/root/", "/mnt/wsl/"] as const;
const WSL_DISTRO_SHARE = "\\\\wsl$\\Ubuntu";

export function mapWslWindowsPath(rawPath: string | null | undefined): WslWindowsPathMap | null {
  if (rawPath === null || rawPath === undefined) return null;
  const path = rawPath.trim();
  if (path === "") return null;

  const [, wslDrive = "", wslRest = ""] = WSL_DRIVE_PATH.exec(path) ?? [];
  if (wslDrive !== "") {
    return {
      wslPath: path,
      windowsPath: `${wslDrive.toUpperCase()}:\\${wslRest.replaceAll("/", "\\")}`,
      direction: "wsl-to-win",
    };
  }

  const [, windowsDrive = "", windowsRest = ""] = WINDOWS_DRIVE_PATH.exec(path) ?? [];
  if (windowsDrive !== "") {
    return {
      wslPath: `/mnt/${windowsDrive.toLowerCase()}${windowsRest === "" ? "" : `/${windowsRest.replaceAll("\\", "/")}`}`,
      windowsPath: path,
      direction: "win-to-wsl",
    };
  }

  if (!path.startsWith("/")) return null;
  if (!WSL_POSIX_PREFIXES.some((prefix) => path.toLowerCase().startsWith(prefix))) return null;
  return {
    wslPath: path,
    windowsPath: `${WSL_DISTRO_SHARE}${path.replaceAll("/", "\\")}`,
    direction: "posix-wsl",
  };
}

export type DataTaskPromptMode = "query" | "export";

export type DataTaskPromptSource = Pick<
  DataWorkbenchTask,
  | "title"
  | "source"
  | "connection"
  | "datasetId"
  | "filterSummary"
  | "maskingNote"
  | "promptTemplate"
>;

export type DataTaskPromptCopy = Pick<
  typeof en,
  | "dataTaskDbPrompt"
  | "dataTaskDbExportEnding"
  | "dataTaskMaskingNote"
  | "dataTaskQueryEnding"
  | "dataTaskXlsxExportEnding"
  | "dataTaskXlsxPrompt"
>;

export interface DataTaskPromptOptions {
  readonly mode: DataTaskPromptMode;
  readonly copy: DataTaskPromptCopy;
}

type TemplateValues = Readonly<Record<string, string>>;

const fill = (template: string, values: TemplateValues): string =>
  template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );

const exportEnding = (copy: DataTaskPromptCopy, source: DataWorkbenchTask["source"]) =>
  source === "db" ? copy.dataTaskDbExportEnding : copy.dataTaskXlsxExportEnding;

function templatePrompt(task: DataTaskPromptSource, mode: DataTaskPromptMode): string | undefined {
  const template = task.promptTemplate?.trim();
  if (!template) return undefined;
  return fill(template, {
    connection: task.connection ?? "",
    datasetId: task.datasetId ?? "",
    filter: task.filterSummary.trim(),
    mode,
  });
}

export function buildDataTaskPrompt(
  task: DataTaskPromptSource,
  options: DataTaskPromptOptions,
): string {
  const bindingId = task.source === "db" ? task.connection : task.datasetId;
  if (bindingId === null) return "";
  const custom = templatePrompt(task, options.mode);
  if (custom !== undefined) return custom;

  const maskingNote = task.maskingNote.trim();
  const isExport = options.mode === "export";
  const values = {
    title: task.title.trim(),
    connection: task.connection ?? "",
    datasetId: task.datasetId ?? "",
    filter: task.filterSummary.trim(),
    ending: isExport ? exportEnding(options.copy, task.source) : options.copy.dataTaskQueryEnding,
    note: maskingNote === "" ? "" : fill(options.copy.dataTaskMaskingNote, { note: maskingNote }),
  };
  return fill(
    task.source === "db" ? options.copy.dataTaskDbPrompt : options.copy.dataTaskXlsxPrompt,
    values,
  );
}
