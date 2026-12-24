import type {
  GitPanelDiff,
  GitPanelDiffInput,
  GitPanelFile,
} from "@t3tools/contracts/gitCommitPanel";
import {
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CodeXmlIcon,
  FileIcon,
  ListChecksIcon,
  PlusIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import type { GitPanelCopy } from "./copy";

export type DiffSelection = GitPanelDiffInput["selection"];

export function SectionTitle({
  icon: Icon,
  children,
  detail,
}: {
  readonly icon: typeof FileIcon;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-foreground text-background">
        <Icon aria-hidden className="size-4" />
      </span>
      <div className="min-w-0">
        <h3 className="text-sm font-semibold tracking-tight">{children}</h3>
        {detail && <div className="truncate text-xs text-muted-foreground">{detail}</div>}
      </div>
    </div>
  );
}

export const nodeCard =
  "min-w-0 overflow-hidden rounded-2xl border border-border/80 bg-card p-3.5 text-card-foreground shadow-xs";

export function BranchTrackArrows({
  ahead = 0,
  behind = 0,
  copy,
  className,
}: {
  readonly ahead: number | undefined;
  readonly behind: number | undefined;
  readonly copy: GitPanelCopy;
  readonly className?: string;
}) {
  if (ahead <= 0 && behind <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs leading-none font-semibold tabular-nums",
        className,
      )}
    >
      {behind > 0 && (
        <span className="inline-flex items-center gap-0.5 text-info-foreground">
          <ArrowDownLeftIcon className="size-3 shrink-0" aria-hidden />
          <span aria-hidden>{behind}</span>
          <span className="sr-only">{copy.behind(behind)}</span>
        </span>
      )}
      {ahead > 0 && (
        <span className="inline-flex items-center gap-0.5 text-success-foreground">
          <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden />
          <span aria-hidden>{ahead}</span>
          <span className="sr-only">{copy.ahead(ahead)}</span>
        </span>
      )}
    </span>
  );
}

const groups = ["conflict", "staged", "unstaged", "untracked"] as const;

export function FileGroups({
  copy,
  files,
  selected,
  disabled,
  onPick,
  onStage,
}: {
  readonly copy: GitPanelCopy;
  readonly files: readonly GitPanelFile[];
  readonly selected: DiffSelection | null;
  readonly disabled: boolean;
  readonly onPick: (selection: DiffSelection) => void;
  readonly onStage: (kind: "stage" | "unstage", paths: readonly string[]) => void;
}) {
  const unique = new Set(files.map(({ path }) => path)).size;
  const stagedCount = files.filter((file) => file.group === "staged").length;
  const dots = unique === 0 ? 0 : Math.round((stagedCount / unique) * 14);
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <SectionTitle icon={ListChecksIcon}>{copy.changes}</SectionTitle>
        <span
          className="shrink-0 rounded-full bg-muted px-2 py-1 font-mono text-xs tabular-nums"
          aria-label={`${copy.staged}: ${stagedCount}/${unique}`}
        >
          {stagedCount}/{unique}
        </span>
      </div>
      <div className="my-2.5 flex gap-1.5" aria-hidden>
        {Array.from({ length: 14 }, (_, n) => (
          <span
            key={`dot-${n}`}
            className={cn(
              "size-1.5 rounded-full",
              n < dots ? "bg-(--git-panel-signal)" : "bg-muted-foreground/22",
            )}
          />
        ))}
      </div>
      {files.length === 0 && <p className="py-3 text-xs text-muted-foreground">{copy.clean}</p>}
      <div className="max-h-77 space-y-3 overflow-y-auto overscroll-contain">
        {groups.map((group) => {
          const entries = files.filter((file) => file.group === group);
          if (entries.length === 0) return null;
          const stage = group === "staged" ? "unstage" : "stage";
          const paths = entries.filter((file) => !file.path.endsWith("/")).map((file) => file.path);
          const toggleLabel = stage === "stage" ? copy.stage : copy.unstage;
          return (
            <div key={group}>
              <div className="mb-1 flex min-h-6 min-w-0 items-center justify-between gap-1.5">
                <h4
                  className={cn(
                    "flex flex-wrap items-center gap-1.5 text-xs font-medium",
                    group === "conflict" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {copy[group]} <span className="font-mono tabular-nums">{entries.length}</span>
                </h4>
                {group !== "conflict" && paths.length > 1 && (
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    disabled={disabled || paths.length > 2000}
                    onClick={() => onStage(stage, paths)}
                  >
                    {stage === "stage" ? copy.stageAll : copy.unstageAll}
                  </Button>
                )}
              </div>
              <ul className="space-y-1">
                {entries.map((file) => {
                  const active =
                    selected?.kind === "file" &&
                    selected.group === group &&
                    selected.path === file.path;
                  const slash = file.path.lastIndexOf("/", file.path.length - 2);
                  return (
                    <li
                      key={file.path}
                      className={cn(
                        "flex min-w-0 items-center gap-0.5 rounded-xl border py-0.5 ps-1",
                        active ? "border-border bg-muted/72" : "border-transparent bg-muted/42",
                      )}
                    >
                      <Button
                        size="icon-sm-pill"
                        variant={group === "staged" ? "default" : "ghost-muted"}
                        aria-pressed={group === "staged"}
                        aria-label={`${toggleLabel}: ${file.path}`}
                        disabled={disabled || file.path.endsWith("/")}
                        onClick={() => onStage(stage, [file.path])}
                      >
                        {group === "staged" ? <CheckIcon /> : <PlusIcon />}
                      </Button>
                      <Button
                        size="sm-multiline"
                        variant="ghost"
                        className="h-auto min-w-0 flex-1 justify-start text-start"
                        aria-pressed={active}
                        aria-label={file.path}
                        onClick={() => onPick({ kind: "file", path: file.path, group })}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-xs">
                            {file.path.slice(slash + 1)}
                          </span>
                          {slash > 0 && (
                            <span className="block truncate text-3xs text-muted-foreground">
                              {file.path.slice(0, slash)}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 font-mono text-3xs tabular-nums">
                          <span className="text-muted-foreground">{file.change} </span>
                          {file.added === null || file.removed === null ? (
                            <span aria-label={copy.noStats}>·</span>
                          ) : (
                            <>
                              <span className="text-success-foreground">+{file.added}</span>{" "}
                              <span className="text-destructive-foreground">−{file.removed}</span>
                            </>
                          )}
                        </span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </>
  );
}

const PATCH_LINE_LIMIT = 1200;

export function DiffCard({
  copy,
  selected,
  diff,
  error,
  pending,
}: {
  readonly copy: GitPanelCopy;
  readonly selected: DiffSelection | null;
  readonly diff: GitPanelDiff | null;
  readonly error: string | null;
  readonly pending: boolean;
}) {
  const label = selected?.kind === "file" ? selected.path : selected?.oid.slice(0, 12);
  const lines = diff?.patch ? diff.patch.replace(/\n$/, "").split("\n") : [];
  const occurrences = new Map<string, number>();
  const rows = lines.slice(0, PATCH_LINE_LIMIT).map((line) => {
    const occurrence = (occurrences.get(line) ?? 0) + 1;
    occurrences.set(line, occurrence);
    return { key: `${occurrence}:${line}`, line };
  });
  const wasClipped = diff?.truncated || lines.length > PATCH_LINE_LIMIT;
  return (
    <section className={nodeCard} aria-label={copy.diff}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <SectionTitle icon={CodeXmlIcon}>{copy.diff}</SectionTitle>
        {selected?.kind === "file" && (
          <span className="rounded-full bg-muted px-2 py-1 text-2xs text-muted-foreground">
            {copy[selected.group]}
          </span>
        )}
      </div>
      {label && (
        <p className="mt-2 font-mono text-xs wrap-anywhere text-muted-foreground">{label}</p>
      )}
      <div className="mt-2.5 overflow-hidden rounded-xl border border-border/70 bg-background/72">
        {error ? (
          <p className="p-3 text-xs wrap-anywhere text-destructive-foreground" role="alert">
            {error}
          </p>
        ) : lines.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">
            {!selected ? copy.noDiff : pending ? copy.loading : copy.emptyDiff}
          </p>
        ) : (
          <pre
            className="max-h-68 overflow-auto overscroll-contain py-1 font-mono text-2xs leading-5"
            tabIndex={0}
            aria-label={copy.diff}
          >
            {rows.map(({ key, line }) => (
              <span
                key={key}
                className={cn(
                  "block min-w-max px-3",
                  line.startsWith("+") &&
                    !line.startsWith("+++") &&
                    "bg-success/10 text-success-foreground",
                  line.startsWith("-") &&
                    !line.startsWith("---") &&
                    "bg-destructive/10 text-destructive-foreground",
                  line.startsWith("@@") && "bg-muted/70 text-muted-foreground",
                )}
              >
                {line || " "}
              </span>
            ))}
          </pre>
        )}
        {wasClipped && (
          <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">{copy.truncated}</p>
        )}
      </div>
    </section>
  );
}
