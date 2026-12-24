import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SafeDataAuditRecord } from "@t3tools/contracts/safeData";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon, RefreshCwIcon, SearchIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatShortTimestamp } from "~/timestampFormat";
import { isSafeDataApiError, isSafeDataUnavailableError, safeDataApi } from "./api";
import { MaskingRecordDetail } from "./MaskingRecordDetail";
import {
  matchesRecordFilter,
  RECORD_STATUS_LABELS,
  recordStatusTone,
  sourceBadgeLabel,
  sourceBadgeTone,
  type SafeDataSourceFilter,
} from "./recordsModel";
import { useSafeDatasetStore } from "./store";

const EMPTY_RECORDS: ReadonlyArray<SafeDataAuditRecord> = [];

interface SafeDataRecordsFailure {
  readonly unreachable: boolean;
  readonly message: string;
}

const safeDataRecordsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    Effect.gen(function* () {
      const countAtStart = useSafeDatasetStore.getState().recordCountByEnvironmentId[environmentId];
      const { records } = yield* Effect.tryPromise({
        try: (signal) => safeDataApi.listRecords(environmentId, { limit: 200 }, signal),
        catch: (error: unknown): SafeDataRecordsFailure => ({
          unreachable: isSafeDataUnavailableError(error),
          message:
            isSafeDataApiError(error) || error instanceof Error
              ? error.message
              : mSource(msg("Could not load masking records.")),
        }),
      });
      const store = useSafeDatasetStore.getState();
      if (store.recordCountByEnvironmentId[environmentId] === countAtStart) {
        store.setRecordCount(environmentId, records.length);
      }
      return records;
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web:safe-data:records:${environmentId}`)),
);

interface MaskingRecordsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly initialRecordId?: string | null;
  readonly initialDatasetId?: string | null;
}

export function MaskingRecordsPanel(props: MaskingRecordsPanelProps) {
  return (
    <MaskingRecordsScope
      key={JSON.stringify([props.environmentId, props.initialRecordId, props.initialDatasetId])}
      {...props}
    />
  );
}

function MaskingRecordsScope({
  environmentId,
  initialRecordId = null,
  initialDatasetId = null,
}: MaskingRecordsPanelProps) {
  const gt = useGT();
  const resolveMsg = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const recordsAtom = safeDataRecordsAtom(environmentId);
  const recordsResult = useAtomValue(recordsAtom);
  const refreshRecords = useAtomRefresh(recordsAtom);
  const [sourceFilter, setSourceFilter] = useState<SafeDataSourceFilter>("all");
  const [searchQuery, setSearchQuery] = useState(initialDatasetId ?? "");
  const [activeRecordId, setActiveRecordId] = useState<string | null>(initialRecordId);

  const records = AsyncResult.getOrElse(recordsResult, () => EMPTY_RECORDS);
  const loading = recordsResult.waiting;
  const failure =
    recordsResult._tag === "Failure"
      ? Option.getOrNull(Cause.findErrorOption(recordsResult.cause))
      : null;
  const errorMessage = failure?.message ?? null;
  const daemonUnreachable = failure?.unreachable ?? false;

  if (activeRecordId !== null) {
    return (
      <MaskingRecordDetail
        key={JSON.stringify([environmentId, activeRecordId, sourceFilter, searchQuery])}
        environmentId={environmentId}
        recordId={activeRecordId}
        sourceFilter={sourceFilter}
        onBack={() => setActiveRecordId(null)}
        onSelectRecord={(nextId) => setActiveRecordId(nextId)}
        onRecordMutated={refreshRecords}
      />
    );
  }

  const totalCount = records.length;
  const dbCount = records.filter((r) => r.source === "mysql" || r.source === "pg").length;
  const xlsxCount = records.filter((r) => r.source === "xlsx" || r.source === "intercept").length;
  const filtered = records.filter((record) =>
    matchesRecordFilter(record, sourceFilter, searchQuery),
  );

  return (
    <div className="flex flex-col gap-3" data-safe-records-list="true">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-base font-semibold text-foreground">
            <T>Masking records</T>
          </h2>
          <span className="text-xs text-muted-foreground">
            <T>
              <Var>{totalCount}</Var> records · unified database & spreadsheet audit
            </T>
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loading}
          onClick={refreshRecords}
          data-safe-records-refresh="true"
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          <T>Refresh</T>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-border bg-muted p-0.5">
          {(
            [
              { id: "all", label: gt`All (${{ count: totalCount }})` },
              { id: "db", label: gt`Database (${{ count: dbCount }})` },
              { id: "xlsx", label: gt`Spreadsheets (${{ count: xlsxCount }})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-safe-source-filter={tab.id}
              onClick={() => setSourceFilter(tab.id)}
              className={cn(
                "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                sourceFilter === tab.id
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex w-full items-center gap-1.5 sm:w-64">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={gt`Search table, file, or agent…`}
            aria-label={gt`Search masking records`}
            data-safe-records-search="true"
          />
        </div>
      </div>

      {errorMessage ? (
        <div className="flex flex-col items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-destructive">
            <ShieldAlertIcon className="size-4 shrink-0" aria-hidden="true" />
            {daemonUnreachable ? (
              <T>Safe Data daemon is unreachable (fail-closed)</T>
            ) : (
              <T>Failed to load masking records</T>
            )}
          </div>
          <p className="text-muted-foreground">{errorMessage}</p>
          <Button type="button" size="xs" variant="outline" onClick={refreshRecords}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="hidden grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_150px] gap-3 border-b border-border/70 bg-muted px-4 py-2 text-2xs font-medium text-muted-foreground sm:grid">
          <span>
            <T>Source</T>
          </span>
          <span>
            <T>Masking summary</T>
          </span>
          <span className="text-right">
            <T>Status & time</T>
          </span>
        </div>

        {loading && records.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <T>Loading audit records…</T>
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">
            <T>No matching masking records found.</T>
          </div>
        ) : (
          filtered.map((record) => {
            const badgeTone = sourceBadgeTone(record.source);
            const statusTone = recordStatusTone(record.status);
            const categories = Object.keys(record.category_counts);
            const statLabel =
              record.export_id !== null ||
              record.browse_id !== null ||
              record.source === "intercept"
                ? gt`0 bytes egress`
                : gt`${{ count: record.total_masked_count }} masked`;

            return (
              <button
                key={record.record_id}
                type="button"
                data-safe-record-row={record.record_id}
                onClick={() => setActiveRecordId(record.record_id)}
                className="group grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border/60 px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-muted/60 sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_150px]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 font-mono text-3xs font-semibold",
                        badgeTone === "db" && "bg-info/12 text-info-foreground",
                        badgeTone === "xlsx" && "bg-success/12 text-success-foreground",
                        badgeTone === "block" && "bg-primary/15 text-primary",
                      )}
                    >
                      {sourceBadgeLabel(record.source)}
                    </span>
                    <span className="truncate text-xs font-semibold text-foreground">
                      {record.target_name}
                    </span>
                  </div>
                  <div className="mt-1 truncate text-2xs text-muted-foreground">
                    {record.summary}
                  </div>
                </div>

                <div className="col-span-full min-w-0 sm:col-span-1">
                  <div className="text-xs font-medium text-foreground">{statLabel}</div>
                  <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                    {categories.length > 0 ? categories.join(" / ") : record.agent}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2">
                  <div className="text-right">
                    <div
                      className={cn(
                        "inline-flex items-center gap-1.5 text-2xs font-medium",
                        statusTone === "ok" && "text-success-foreground",
                        statusTone === "warn" && "text-warning-foreground",
                        statusTone === "error" && "text-destructive",
                        statusTone === "muted" && "text-muted-foreground",
                      )}
                    >
                      <span className="size-1.5 rounded-full bg-current" />
                      {resolveMsg(RECORD_STATUS_LABELS[record.status])}
                    </div>
                    <div className="mt-0.5 font-mono text-2xs text-muted-foreground">
                      {formatShortTimestamp(record.created_at, timestampFormat) ||
                        record.created_at}
                    </div>
                  </div>
                  <ChevronRightIcon
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                    aria-hidden="true"
                  />
                </div>
              </button>
            );
          })
        )}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-2xs text-muted-foreground">
        <span>
          <T>Click any record to inspect field-by-field masking details or approve staging</T>
        </span>
        <span>
          <T>Original values stay in local RAM only · zero plaintext persisted on disk</T>
        </span>
      </div>
    </div>
  );
}
