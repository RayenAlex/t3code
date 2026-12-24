import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SafeDataAuditDetectionEntry,
  SafeDataBrowseViewJsonResponse,
  SafeDataRecordDetailResponse,
  SafeDataRecordRevealResponse,
} from "@t3tools/contracts/safeData";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource as m, msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { isSafeDataApiError, safeDataApi } from "./api";
import {
  categoryDotColorClass,
  formatRecordLocations,
  normalizeDiffBlocks,
  RECORD_STATUS_LABELS,
  recordStatusTone,
  resolveDetectionDisplayText,
  sourceBadgeLabel,
  sourceBadgeTone,
  splitMaskedTextIntoSegments,
  type SafeDataDetailViewMode,
  type SafeDataSourceFilter,
} from "./recordsModel";

type RecordScope = [
  environmentId: EnvironmentId,
  recordId: string,
  sourceFilter: SafeDataSourceFilter,
];

function recordRequest<A>(
  label: string,
  load: (key: string, signal: AbortSignal) => Promise<A>,
  fallback: () => string,
) {
  return Atom.family((key: string | null) => {
    const request: Effect.Effect<A | null, string> =
      key === null
        ? Effect.succeed(null)
        : Effect.tryPromise({
            try: (signal) => load(key, signal),
            catch: (error: unknown) =>
              isSafeDataApiError(error) || error instanceof Error ? error.message : fallback(),
          });
    return Atom.make(request).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`web:safe-data:${label}:${key}`),
    );
  });
}

const recordDetailAtom = recordRequest(
  "record-detail",
  (key, signal) => {
    const [environmentId, recordId, filter] = JSON.parse(key) as RecordScope;
    return safeDataApi.getRecord(environmentId, recordId, filter, signal);
  },
  () => m(msg("Could not load masking record details.")),
);

const stagingDiffAtom = recordRequest(
  "record-staging-diff",
  (key, signal) => {
    const [environmentId, , , stagingId] = JSON.parse(key) as [...RecordScope, string];
    return safeDataApi.getStagingDiff(environmentId, stagingId, { offset: 0, limit: 50 }, signal);
  },
  () => m(msg("Could not load staging plaintext diff.")),
);

const browseViewAtom = recordRequest(
  "record-browse-view",
  (key, signal) => {
    const [environmentId, , , browseId] = JSON.parse(key) as [...RecordScope, string];
    return safeDataApi.viewBrowseJson(environmentId, browseId, signal);
  },
  () => m(msg("Browse snapshot not found or expired.")),
);

const datasetPreviewAtom = recordRequest(
  "record-dataset-preview",
  async (key, signal) => {
    const [environmentId, recordId, filter, datasetId, missingDetections] = JSON.parse(key) as [
      ...RecordScope,
      string,
      boolean,
    ];
    const preview = await safeDataApi.previewDataset(
      environmentId,
      datasetId,
      { limit: 15 },
      signal,
    );
    signal.throwIfAborted();
    const hasDetectedSpans = preview.sheets.some((sheet) =>
      sheet.rows.some((row) => Object.keys(row.spans).length > 0),
    );
    const detail =
      missingDetections && hasDetectedSpans
        ? await safeDataApi.getRecord(environmentId, recordId, filter, signal).catch(() => null)
        : null;
    signal.throwIfAborted();
    return { preview, detail };
  },
  () => m(msg("Could not load masking record details.")),
);

function getRecordRequestError<A>(result: AsyncResult.AsyncResult<A, string>): string | null {
  return result._tag === "Failure" ? String(Cause.squash(result.cause)) : null;
}

export function MaskingRecordDetail({
  environmentId,
  recordId,
  sourceFilter,
  onBack,
  onSelectRecord,
  onRecordMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly recordId: string;
  readonly sourceFilter: SafeDataSourceFilter;
  readonly onBack: () => void;
  readonly onSelectRecord: (recordId: string) => void;
  readonly onRecordMutated: () => void;
}) {
  const gt = useGT();
  const resolveMsg = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const recordScope: RecordScope = [environmentId, recordId, sourceFilter];
  const detailResult = useAtomValue(recordDetailAtom(JSON.stringify(recordScope)));
  const loaded = AsyncResult.getOrElse(detailResult, () => null);
  const [detailOverride, setDetailOverride] = useState<SafeDataRecordDetailResponse | null>(null);
  const [browseViewOverride, setBrowseViewOverride] =
    useState<SafeDataBrowseViewJsonResponse | null>(null);
  const [browseViewErrorOverride, setBrowseViewErrorOverride] = useState<string | null | undefined>(
    undefined,
  );

  const baseDetail = detailOverride ?? loaded;
  const stagingId =
    baseDetail?.status === "discarded"
      ? null
      : (baseDetail?.staging?.staging_id ?? baseDetail?.staging_id);
  const browseId = baseDetail?.browse_id;
  const previewDatasetId =
    baseDetail &&
    baseDetail.diffBlocks.length === 0 &&
    browseId === null &&
    baseDetail.staging_id === null &&
    baseDetail.metadata.tool !== "xlsx_query_masked"
      ? baseDetail.dataset_id
      : null;

  const stagingResult = useAtomValue(
    stagingDiffAtom(stagingId ? JSON.stringify([...recordScope, stagingId]) : null),
  );
  const browseResult = useAtomValue(
    browseViewAtom(browseId ? JSON.stringify([...recordScope, browseId]) : null),
  );
  const previewResult = useAtomValue(
    datasetPreviewAtom(
      previewDatasetId
        ? JSON.stringify([...recordScope, previewDatasetId, loaded?.detections.length === 0])
        : null,
    ),
  );

  const previewBundle = AsyncResult.getOrElse(previewResult, () => null);
  const detail = detailOverride ?? previewBundle?.detail ?? loaded;
  const preview = previewBundle?.preview ?? null;
  const stagingDiff = AsyncResult.getOrElse(stagingResult, () => null);
  const stagingDiffError = getRecordRequestError(stagingResult);
  const browseView = browseViewOverride ?? AsyncResult.getOrElse(browseResult, () => null);
  const browseViewError =
    browseViewErrorOverride === undefined
      ? getRecordRequestError(browseResult)
      : browseViewErrorOverride;
  const loading = detailResult.waiting && detail === null;
  const loadError = getRecordRequestError(detailResult);

  const actionRequests = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel record actions when their mounted scope closes.
  useEffect(() => {
    const controller = new AbortController();
    actionRequests.current = controller;
    return () => {
      controller.abort();
      actionRequests.current = null;
    };
  }, []);

  const [viewMode, setViewMode] = useState<SafeDataDetailViewMode>("split");
  const [selectedToken, setSelectedToken] = useState<string | null>(null);
  const [hoveredToken, setHoveredToken] = useState<string | null>(null);
  const [revealedByToken, setRevealedByToken] = useState<
    Readonly<Record<string, SafeDataRecordRevealResponse>>
  >({});
  const [revealingTokens, setRevealingTokens] = useState<ReadonlySet<string>>(() => new Set());
  const [sqlFoldOpen, setSqlFoldOpen] = useState(false);
  const [summaryFoldOpen, setSummaryFoldOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const requestReveal = (token: string) => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail || !token || token in revealedByToken || revealingTokens.has(token))
      return;
    setRevealingTokens((prev) => {
      const next = new Set(prev);
      next.add(token);
      return next;
    });
    void safeDataApi
      .revealRecord(environmentId, detail.record_id, { token }, signal)
      .then((res) => {
        if (signal.aborted) return;
        setRevealedByToken((prev) => ({ ...prev, [token]: res }));
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const message =
          isSafeDataApiError(error) || error instanceof Error
            ? error.message
            : m(msg("Could not reveal original value."));
        toastManager.add({
          type: "error",
          title: m(msg("Reveal failed")),
          description: message,
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setRevealingTokens((prev) => {
          const next = new Set(prev);
          next.delete(token);
          return next;
        });
      });
  };

  const selectAndRevealToken = (token: string, options?: { readonly toggle?: boolean }) => {
    setSelectedToken((prev) => (options?.toggle && prev === token ? null : token));
    requestReveal(token);
  };

  const handleToggleAllow = (det: SafeDataAuditDetectionEntry) => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail || actionBusy) return;
    setActionBusy(`allow:${det.token}`);
    void safeDataApi
      .allowRecord(
        environmentId,
        detail.record_id,
        {
          token: det.token,
          allowed: !det.allowed,
        },
        signal,
      )
      .then((res) => {
        if (signal.aborted) return;
        setDetailOverride((prev) => {
          const base = prev ?? detail;
          return { ...base, ...res.record };
        });
        onRecordMutated();
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        toastManager.add({
          type: "error",
          title: m(msg("Could not update allowlist")),
          description:
            isSafeDataApiError(error) || error instanceof Error
              ? error.message
              : m(msg("Failed to update allowlist rule.")),
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setActionBusy(null);
      });
  };

  const stagingDiffReady =
    detail?.staging !== null &&
    detail?.staging !== undefined &&
    stagingDiff !== null &&
    stagingDiffError === null &&
    stagingDiff.stagingId === detail.staging.staging_id;

  const handleApproveCommit = () => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail || !detail.staging || !stagingDiffReady || !stagingDiff || actionBusy)
      return;
    const stagingId = stagingDiff.stagingId;
    setActionBusy("approve");
    void safeDataApi
      .approveCommitStaging(
        environmentId,
        stagingId,
        {
          staging_hash: stagingDiff.stagingHash,
          ...(stagingDiff.commitId ? { commit_id: stagingDiff.commitId } : {}),
        },
        signal,
      )
      .then((res) => {
        if (signal.aborted) return;
        setActionNotice(
          res.alreadyCommitted
            ? m(msg`Already committed (${{ rows: res.rowsAffected }} rows)`)
            : m(msg`Atomically committed ${{ rows: res.rowsAffected }} rows`),
        );
        return safeDataApi
          .getRecord(environmentId, detail.record_id, sourceFilter, signal)
          .then((fresh) => {
            if (signal.aborted) return;
            setDetailOverride(fresh);
            onRecordMutated();
          })
          .catch(() => {
            if (signal.aborted) return;
            onRecordMutated();
            toastManager.add({
              type: "warning",
              title: m(msg("Committed, but details failed to refresh")),
              description: m(
                msg(
                  "The database commit succeeded. Reload this record to see the updated summary.",
                ),
              ),
              data: { hideCopyButton: true },
            });
          });
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        toastManager.add({
          type: "error",
          title: m(msg("Staging commit failed (rolled back)")),
          description:
            isSafeDataApiError(error) || error instanceof Error
              ? error.message
              : m(msg("Atomic commit failed; target table was untouched.")),
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setActionBusy(null);
      });
  };

  const handleDiscardStaging = () => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail || !detail.staging || actionBusy) return;
    const stagingId = detail.staging.staging_id;
    setActionBusy("discard");
    void safeDataApi
      .discardStaging(environmentId, stagingId, signal)
      .then(() => {
        if (signal.aborted) return;
        setActionNotice(m(msg("Staging discarded; target database untouched.")));
        return safeDataApi
          .getRecord(environmentId, detail.record_id, sourceFilter, signal)
          .then((fresh) => {
            if (signal.aborted) return;
            setDetailOverride(fresh);
            onRecordMutated();
          });
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        toastManager.add({
          type: "error",
          title: m(msg("Could not discard staging")),
          description:
            isSafeDataApiError(error) || error instanceof Error
              ? error.message
              : m(msg("Failed to discard staged table.")),
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setActionBusy(null);
      });
  };

  const handleDownloadExport = () => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail?.export_id || actionBusy) return;
    setActionBusy("download");
    void safeDataApi
      .downloadExport(environmentId, detail.export_id, `${detail.export_id}.xlsx`, signal)
      .then(({ filename }) => {
        if (signal.aborted) return;
        setActionNotice(m(msg`Downloaded ${{ filename }}`));
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        toastManager.add({
          type: "error",
          title: m(msg("Export download failed")),
          description:
            isSafeDataApiError(error) || error instanceof Error
              ? error.message
              : m(msg("Could not download exported workbook.")),
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setActionBusy(null);
      });
  };

  const handleOpenBrowseView = () => {
    const signal = actionRequests.current?.signal;
    if (!signal || !detail?.browse_id || actionBusy) return;
    setActionBusy("browse");
    setBrowseViewErrorOverride(null);
    void safeDataApi
      .viewBrowseJson(environmentId, detail.browse_id, signal)
      .then((data) => {
        if (signal.aborted) return;
        setBrowseViewOverride(data);
        setBrowseViewErrorOverride(null);
        setActionNotice(m(msg`Loaded local plaintext table (${{ rows: data.rowCount }} rows)`));
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const message =
          isSafeDataApiError(error) || error instanceof Error
            ? error.message
            : m(msg("Browse snapshot not found or expired."));
        setBrowseViewErrorOverride(message);
        toastManager.add({
          type: "error",
          title: m(msg("Could not open local view")),
          description: message,
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        if (signal.aborted) return;
        setActionBusy(null);
      });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <T>Loading masking details…</T>
      </div>
    );
  }

  if (loadError || !detail) {
    return (
      <div className="space-y-3 py-8 text-center">
        <p className="text-sm text-destructive">{loadError ?? gt`Record not found.`}</p>
        <Button variant="outline" size="sm" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" />
          <T>Back to masking records</T>
        </Button>
      </div>
    );
  }

  const detections = detail.detections;
  const detectionMap = new Map(detections.map((d) => [d.token, d]));
  const focusToken = hoveredToken ?? selectedToken;
  const expandedToken = selectedToken ?? detections[0]?.token ?? null;
  const activeDetections = detections.filter((d) => !d.allowed);
  const totalMaskedHits = activeDetections.reduce((sum, d) => sum + d.count, 0);

  const badgeTone = sourceBadgeTone(detail.source);
  const statusTone = recordStatusTone(detail.status);
  const diffBlocks = normalizeDiffBlocks(detail, preview);

  const isSplit = viewMode === "split";
  const showOrig = viewMode === "orig" || isSplit;
  const showMasked = viewMode === "masked" || isSplit;

  const sqlText = typeof detail.metadata.sql === "string" ? detail.metadata.sql : null;
  const rowCountMeta =
    typeof detail.metadata.row_count === "number" ? detail.metadata.row_count : null;
  const exportColumns = Array.isArray(detail.metadata.columns)
    ? detail.metadata.columns.filter((c): c is string => typeof c === "string")
    : [];

  const expiredLabel = gt`Original value expired`;
  const releasedLabel = gt`Allowlisted (unmasked)`;

  const renderOriginalCell = (maskedText: string, fallbackToken: string) => {
    const segments = splitMaskedTextIntoSegments(maskedText);
    if (segments.length === 0 && fallbackToken) {
      const det = detectionMap.get(fallbackToken);
      const revealed = revealedByToken[fallbackToken];
      const shown = det
        ? resolveDetectionDisplayText({
            detection: det,
            revealed,
            isFocused: focusToken === fallbackToken,
            expiredLabel,
            releasedLabel,
          })
        : { text: revealed?.plaintext ?? "•••••", expired: revealed?.available === false };
      return (
        <button
          type="button"
          onClick={() => selectAndRevealToken(fallbackToken)}
          onMouseEnter={() => setHoveredToken(fallbackToken)}
          onMouseLeave={() => setHoveredToken(null)}
          className={cn(
            "cursor-pointer border-b-2 border-primary pb-px text-left transition-colors",
            focusToken === fallbackToken && "rounded bg-primary/15 px-1",
            shown.expired && "border-warning text-warning-foreground",
          )}
        >
          {shown.text}
        </button>
      );
    }

    return segments.map((seg) => {
      if (seg.kind === "text") {
        return <span key={seg.key}>{seg.text}</span>;
      }
      const det = detectionMap.get(seg.token);
      const revealed = revealedByToken[seg.token];
      if (det?.allowed) {
        return (
          <span key={seg.key} className="text-muted-foreground underline decoration-dotted">
            {revealed?.available && revealed.plaintext ? revealed.plaintext : releasedLabel}
          </span>
        );
      }
      const display = det
        ? resolveDetectionDisplayText({
            detection: det,
            revealed,
            isFocused: focusToken === seg.token,
            expiredLabel,
            releasedLabel,
          })
        : {
            text:
              revealed?.available && revealed.plaintext !== null
                ? revealed.plaintext
                : revealed?.available === false
                  ? expiredLabel
                  : "•••••",
            expired: revealed?.available === false,
          };

      return (
        <button
          key={seg.key}
          type="button"
          onClick={() => selectAndRevealToken(seg.token)}
          onMouseEnter={() => setHoveredToken(seg.token)}
          onMouseLeave={() => setHoveredToken(null)}
          aria-label={gt`Reveal original value for ${seg.token}`}
          className={cn(
            "mx-0.5 inline cursor-pointer border-b-2 border-primary pb-px text-left transition-colors",
            focusToken === seg.token && "rounded bg-primary/15 px-1",
            display.expired && "border-warning text-warning-foreground",
          )}
        >
          {display.text}
        </button>
      );
    });
  };

  const renderMaskedCell = (maskedText: string) => {
    const segments = splitMaskedTextIntoSegments(maskedText);
    if (segments.length === 0) return <span className="text-muted-foreground">-</span>;
    return segments.map((seg) => {
      if (seg.kind === "text") {
        return <span key={seg.key}>{seg.text}</span>;
      }
      const det = detectionMap.get(seg.token);
      if (det?.allowed) {
        const revealed = revealedByToken[seg.token];
        return (
          <span key={seg.key} className="text-muted-foreground underline decoration-dotted">
            {revealed?.available && revealed.plaintext ? revealed.plaintext : releasedLabel}
          </span>
        );
      }
      return (
        <button
          key={seg.key}
          type="button"
          onClick={() => selectAndRevealToken(seg.token)}
          onMouseEnter={() => setHoveredToken(seg.token)}
          onMouseLeave={() => setHoveredToken(null)}
          className={cn(
            "mx-0.5 inline-block max-w-full cursor-pointer truncate rounded bg-primary/15 px-1.5 py-px align-bottom font-mono text-2xs text-primary",
            focusToken === seg.token && "ring-1 ring-primary",
          )}
        >
          {seg.token}
        </button>
      );
    });
  };

  const exportSummaryJson =
    detail.export_id !== null
      ? JSON.stringify(
          {
            ok: true,
            exportId: detail.export_id,
            rowCount: rowCountMeta ?? 0,
            columns: exportColumns,
            sentBytes: 0,
          },
          null,
          2,
        )
      : detail.source === "intercept"
        ? JSON.stringify(
            {
              blocked: true,
              reason: detail.metadata.reason ?? "safe_data_required",
              surface: detail.metadata.surface ?? "composer",
              sentBytes: 0,
            },
            null,
            2,
          )
        : null;

  return (
    <div className="flex flex-col gap-3" data-safe-record-detail={detail.record_id}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onBack}
          data-safe-detail-back="true"
        >
          <ArrowLeftIcon className="size-3.5" />
          <T>Back to masking records</T>
        </Button>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!detail.prevRecordId}
            onClick={() => {
              if (detail.prevRecordId) onSelectRecord(detail.prevRecordId);
            }}
            data-safe-detail-prev="true"
          >
            <ChevronLeftIcon className="size-3.5" />
            <T>Previous</T>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!detail.nextRecordId}
            onClick={() => {
              if (detail.nextRecordId) onSelectRecord(detail.nextRecordId);
            }}
            data-safe-detail-next="true"
          >
            <T>Next</T>
            <ChevronRightIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <section className="rounded-xl border border-border bg-card p-3.5 sm:p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
            <span
              className={cn(
                "rounded px-1.5 py-0.5 font-mono text-3xs font-semibold",
                badgeTone === "db" && "bg-info/12 text-info-foreground",
                badgeTone === "xlsx" && "bg-success/12 text-success-foreground",
                badgeTone === "block" && "bg-primary/15 text-primary",
              )}
            >
              {sourceBadgeLabel(detail.source)}
            </span>
            <span>{detail.target_name}</span>
            <span className="font-normal text-muted-foreground">→</span>
            <span className="font-medium text-muted-foreground">{detail.agent}</span>
            <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-2xs font-medium text-muted-foreground">
              {detail.tier} · {resolveMsg(RECORD_STATUS_LABELS[detail.status])}
            </span>
          </div>
          <span
            className={cn(
              "text-xs font-medium",
              statusTone === "ok" && "text-success-foreground",
              statusTone === "warn" && "text-warning-foreground",
              statusTone === "error" && "text-destructive",
              statusTone === "muted" && "text-muted-foreground",
            )}
          >
            {formatDateTimeTimestamp(detail.created_at, timestampFormat) || detail.created_at}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {detail.steps.map((step) => (
            <div key={step.step} className="min-w-0">
              <div
                className={cn(
                  "mb-1.5 inline-grid size-5 place-items-center rounded-full font-mono text-2xs font-semibold",
                  step.status === "done" && "bg-success/15 text-success-foreground",
                  step.status === "pending" && "bg-muted text-muted-foreground",
                  step.status === "blocked" && "bg-warning-surface text-warning-foreground",
                  step.status === "skipped" && "bg-muted text-muted-foreground",
                )}
              >
                {step.step}
              </div>
              <div className="text-xs font-semibold text-foreground">{step.label}</div>
              {step.detail ? (
                <div className="mt-0.5 text-2xs leading-snug text-muted-foreground">
                  {step.detail}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_280px]">
        <section className="min-w-0 rounded-xl border border-border bg-card p-3.5 sm:p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Masked content</T>
              </h3>
              <span className="text-xs text-muted-foreground">
                {detail.export_id
                  ? gt`Full table stays local; model receives zero data rows`
                  : detail.browse_id
                    ? gt`Query result stays local; model receives only opaque browse ID`
                    : detail.source === "intercept"
                      ? gt`Blocked before ordinary attachment write or plaintext extraction`
                      : gt`Only changed columns and sample rows shown`}
              </span>
            </div>

            <div className="inline-flex rounded-lg border border-border bg-muted p-0.5">
              {(
                [
                  { id: "orig", label: gt`Original` },
                  { id: "masked", label: gt`Model view` },
                  { id: "split", label: gt`Compare` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-safe-view-mode={tab.id}
                  onClick={() => setViewMode(tab.id)}
                  className={cn(
                    "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    viewMode === tab.id
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {sqlText ? (
            <div className="mb-2">
              <button
                type="button"
                onClick={() => setSqlFoldOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted px-3 py-1.5 text-left text-xs text-muted-foreground hover:border-border hover:text-foreground"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  {sqlFoldOpen ? (
                    <ChevronDownIcon className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronRightIcon className="size-3.5 shrink-0" />
                  )}
                  {detail.source === "xlsx" ? (
                    <T>Read-only DuckDB SQL · local Vault</T>
                  ) : (
                    <T>Read-only SQL · SET TRANSACTION READ ONLY</T>
                  )}
                </span>
                <span className="shrink-0 font-mono text-2xs">
                  {rowCountMeta !== null ? (
                    <T>
                      <Var>{rowCountMeta}</Var> rows
                    </T>
                  ) : null}
                </span>
              </button>
              {sqlFoldOpen ? (
                <pre className="mt-1.5 overflow-x-auto rounded-lg border border-dashed border-border p-2.5 font-mono text-2xs leading-relaxed text-muted-foreground">
                  {sqlText}
                </pre>
              ) : null}
            </div>
          ) : null}

          {diffBlocks.length > 0 ? (
            <div className="space-y-2.5">
              {diffBlocks.map((block) => (
                <div
                  key={`${block.title}:${block.subtitle}:${block.fields[0]?.token ?? block.fields[0]?.column ?? "empty"}`}
                  className="overflow-hidden rounded-lg border border-border bg-background"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/60 px-3 py-1.5 text-xs">
                    <span className="font-mono text-muted-foreground">
                      <strong className="mr-1.5 font-sans font-semibold text-foreground">
                        {block.title}
                      </strong>
                      {block.subtitle}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      <T>
                        <Var>{block.fields.length}</Var> sensitive fields
                      </T>
                    </span>
                  </div>
                  <div>
                    {block.fields.map((field) => (
                      <div
                        key={`${field.column}:${field.token}`}
                        className={cn(
                          "grid border-b border-border/60 text-xs leading-relaxed last:border-b-0",
                          isSplit
                            ? "grid-cols-1 md:grid-cols-[96px_minmax(0,1fr)_minmax(0,1.1fr)]"
                            : "grid-cols-1 md:grid-cols-[96px_minmax(0,1fr)]",
                        )}
                      >
                        <div className="truncate bg-muted/35 px-2.5 py-2 font-mono text-2xs text-muted-foreground">
                          {field.column}
                        </div>
                        {showOrig ? (
                          <div className="min-w-0 px-3 py-2 break-words">
                            {renderOriginalCell(field.masked, field.token)}
                          </div>
                        ) : null}
                        {showMasked ? (
                          <div
                            className={cn(
                              "min-w-0 px-3 py-2 break-words",
                              isSplit && "border-t border-border/60 md:border-t-0 md:border-l",
                            )}
                          >
                            {renderMaskedCell(field.masked)}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : exportSummaryJson ? (
            <div className="overflow-hidden rounded-lg border border-border bg-background">
              <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/60 px-3 py-1.5 text-xs">
                <span className="font-semibold text-foreground">{detail.target_name}</span>
                <span className="font-mono text-2xs text-success-foreground">
                  <T>0 bytes sent to model</T>
                </span>
              </div>
              <div className={cn("grid", isSplit ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1")}>
                {showOrig ? (
                  <div className="p-3 text-xs leading-relaxed text-foreground">
                    <div className="mb-1 text-2xs font-medium text-muted-foreground">
                      <T>Local host artifact</T>
                    </div>
                    <p>{detail.summary}</p>
                    {exportColumns.length > 0 ? (
                      <p className="mt-1 font-mono text-2xs text-muted-foreground">
                        {exportColumns.join(", ")}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {showMasked ? (
                  <div
                    className={cn(
                      "p-3",
                      isSplit && "border-t border-border/60 md:border-t-0 md:border-l",
                    )}
                  >
                    <div className="mb-1 text-2xs font-medium text-muted-foreground">
                      <T>Payload returned to model</T>
                    </div>
                    <pre className="overflow-x-auto font-mono text-2xs leading-relaxed text-muted-foreground">
                      {exportSummaryJson}
                    </pre>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              {detail.summary}
            </div>
          )}

          {stagingResult.waiting ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" aria-hidden="true" />
              <T>Loading masking details…</T>
            </div>
          ) : stagingDiffError ? (
            <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <T>
                Failed to load staging plaintext diff; approval is locked until diff loads:{" "}
                <Var>{stagingDiffError}</Var>
              </T>
            </div>
          ) : null}

          {stagingDiff ? (
            <div className="mt-3 overflow-hidden rounded-lg border border-border bg-background">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/60 px-3 py-1.5 text-xs">
                <span className="font-semibold text-foreground">
                  <T>
                    Staging plaintext preview · <Var>{stagingDiff.target_connection}</Var>.
                    <Var>{stagingDiff.target_table}</Var>
                  </T>
                </span>
                <span className="font-mono text-2xs text-muted-foreground">
                  <T>
                    <Var>{stagingDiff.totalRows}</Var> rows · hash{" "}
                    <Var>{stagingDiff.stagingHash.slice(0, 12)}</Var>
                  </T>
                </span>
              </div>
              {stagingDiff.rows.length > 0 ? (
                <div className="max-h-64 overflow-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-muted/90 font-mono text-2xs text-muted-foreground">
                      <tr>
                        <th className="border-b border-border px-2.5 py-1.5">OP</th>
                        {stagingDiff.rows.some((row) => row.rawRow !== undefined) ? (
                          <th className="border-b border-border px-2.5 py-1.5">
                            <T>Source row</T>
                          </th>
                        ) : null}
                        {stagingDiff.columns.map((col) => (
                          <th key={col} className="border-b border-border px-2.5 py-1.5">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {stagingDiff.rows.map((row) => {
                        const hasAnyRaw = stagingDiff.rows.some((r) => r.rawRow !== undefined);
                        const rawPreview = row.rawRow
                          ? Object.entries(row.rawRow)
                              .filter(
                                ([k, v]) =>
                                  k !== "row_id" && v !== null && v !== undefined && v !== "",
                              )
                              .map(([k, v]) => `${k}: ${String(v)}`)
                              .join(" · ")
                          : "";
                        return (
                          <tr key={row.index} className="border-b border-border/50 last:border-b-0">
                            <td className="px-2.5 py-1.5 font-mono text-3xs font-semibold text-primary">
                              {row.operation}
                            </td>
                            {hasAnyRaw ? (
                              <td className="max-w-56 truncate px-2.5 py-1.5 text-muted-foreground">
                                {rawPreview || "-"}
                              </td>
                            ) : null}
                            {stagingDiff.columns.map((col) => (
                              <td key={col} className="max-w-48 truncate px-2.5 py-1.5">
                                {String(row.stagedRow[col] ?? "")}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="p-3 text-xs text-muted-foreground">
                  <T>No staged rows available to preview.</T>
                </div>
              )}
            </div>
          ) : null}

          {browseViewError ? (
            <div className="mt-3 rounded-lg border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
              <T>
                Local plaintext view unavailable: <Var>{browseViewError}</Var>
              </T>
            </div>
          ) : null}

          {browseView ? (
            <div
              className="mt-3 overflow-hidden rounded-lg border border-border bg-background"
              data-safe-browse-table="true"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/60 px-3 py-1.5 text-xs">
                <span className="font-semibold text-foreground">
                  <T>
                    Local plaintext viewer · <Var>{browseView.connection}</Var> (
                    <Var>{browseView.rowCount}</Var> rows)
                  </T>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setBrowseViewOverride(null)}
                >
                  <T>Close</T>
                </Button>
              </div>
              <div className="max-h-72 overflow-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 bg-muted/90 font-mono text-2xs text-muted-foreground">
                    <tr>
                      {browseView.columns.map((col) => (
                        <th
                          key={col}
                          className="border-b border-border px-2.5 py-1.5 whitespace-nowrap"
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {browseView.rows
                      .map((cells, rowPos) => ({
                        rowKey: `browse-${rowPos}`,
                        cells: browseView.columns.map((column, colPos) => ({
                          cellKey: `${rowPos}-${column}`,
                          text: String(cells[colPos] ?? ""),
                        })),
                      }))
                      .map((row) => (
                        <tr key={row.rowKey} className="border-b border-border/50 last:border-b-0">
                          {row.cells.map((cell) => (
                            <td
                              key={cell.cellKey}
                              className="px-2.5 py-1.5 font-mono whitespace-nowrap select-text"
                            >
                              {cell.text}
                            </td>
                          ))}
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {rowCountMeta !== null || detail.summary ? (
            <div className="mt-2">
              <button
                type="button"
                onClick={() => setSummaryFoldOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted px-3 py-1.5 text-left text-xs text-muted-foreground hover:border-border hover:text-foreground"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  {summaryFoldOpen ? (
                    <ChevronDownIcon className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronRightIcon className="size-3.5 shrink-0" />
                  )}
                  <T>Unchanged rows & audit metadata</T>
                </span>
                <span className="shrink-0 font-mono text-2xs">{detail.policy_version}</span>
              </button>
              {summaryFoldOpen ? (
                <div className="mt-1.5 rounded-lg border border-dashed border-border p-2.5 text-xs text-muted-foreground">
                  {detail.summary}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.staging?.status === "pending_review" ||
          detail.export_id !== null ||
          detail.browse_id !== null ||
          actionNotice !== null ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-xs">
              <span
                className={cn(
                  actionNotice ? "font-medium text-success-foreground" : "text-muted-foreground",
                )}
              >
                {actionNotice ? (
                  actionNotice
                ) : detail.staging?.status === "pending_review" ? (
                  <T>
                    Staging <Var>{detail.staging.staging_id}</Var> ready for human review before
                    atomic commit
                  </T>
                ) : detail.export_id !== null ? (
                  <T>Single-origin streaming download (Web / Desktop / WSL2 / Mobile)</T>
                ) : (
                  <T>Local plaintext viewer (never sent back to model)</T>
                )}
              </span>

              <div className="flex flex-wrap items-center gap-1.5">
                {detail.export_id !== null ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={actionBusy !== null}
                    onClick={handleDownloadExport}
                    data-safe-export-download="true"
                  >
                    <DownloadIcon className="size-3.5" />
                    <T>Download .xlsx</T>
                  </Button>
                ) : null}

                {detail.browse_id !== null ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={actionBusy !== null}
                    onClick={handleOpenBrowseView}
                    data-safe-browse-view="true"
                  >
                    <EyeIcon className="size-3.5" />
                    <T>View local plaintext table</T>
                  </Button>
                ) : null}

                {detail.staging?.status === "pending_review" ? (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={actionBusy !== null}
                      onClick={handleDiscardStaging}
                      data-safe-staging-discard="true"
                    >
                      <Trash2Icon className="size-3.5" />
                      <T>Discard</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={actionBusy !== null || !stagingDiffReady}
                      onClick={handleApproveCommit}
                      data-safe-staging-approve="true"
                    >
                      <CheckIcon className="size-3.5" />
                      <T>Approve & atomic commit</T>
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>

        <aside className="rounded-xl border border-border bg-card p-3.5 sm:p-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              <T>How it was masked</T>
            </h3>
            <span className="text-xs text-muted-foreground">
              {detail.export_id !== null ||
              detail.browse_id !== null ||
              detail.source === "intercept" ? (
                <T>0 bytes egress</T>
              ) : (
                <T>
                  <Var>{activeDetections.length}</Var> items · <Var>{totalMaskedHits}</Var> hits
                </T>
              )}
            </span>
          </div>

          <div className="mt-2.5 flex flex-col gap-2">
            {detections.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                <T>No placeholder tokens recorded for this operation.</T>
              </div>
            ) : (
              detections.map((det) => {
                const isFocused = focusToken === det.token;
                const isExpanded = expandedToken === det.token;
                const revealed = revealedByToken[det.token];
                const isRevealing = revealingTokens.has(det.token);
                const shown = resolveDetectionDisplayText({
                  detection: det,
                  revealed,
                  isFocused,
                  expiredLabel,
                  releasedLabel,
                });

                return (
                  <div
                    key={det.token}
                    role="button"
                    tabIndex={0}
                    data-safe-detection-card={det.token}
                    onClick={() => selectAndRevealToken(det.token)}
                    onFocus={() => requestReveal(det.token)}
                    onMouseEnter={() => setHoveredToken(det.token)}
                    onMouseLeave={() => setHoveredToken(null)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        selectAndRevealToken(det.token);
                      }
                    }}
                    className={cn(
                      "cursor-pointer rounded-lg border bg-background p-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      isFocused ? "border-primary/60 bg-primary/5" : "border-border",
                      det.allowed && "border-dashed opacity-60",
                    )}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <span
                          className={cn(
                            "size-1.5 rounded-full",
                            categoryDotColorClass(det.category),
                          )}
                        />
                        {det.category}
                      </span>
                      <span className="font-mono text-2xs text-muted-foreground">×{det.count}</span>
                    </div>

                    <div className="flex flex-wrap items-baseline gap-1 font-mono text-2xs leading-snug">
                      <span
                        className={cn(
                          "font-medium text-foreground",
                          shown.expired && "text-warning-foreground",
                        )}
                      >
                        {isRevealing ? "…" : shown.text}
                      </span>
                      <span className="text-muted-foreground">→</span>
                      <span className="truncate text-primary">
                        {det.allowed ? releasedLabel : det.token}
                      </span>
                    </div>

                    {shown.expired ? (
                      <div className="mt-1 inline-flex items-center gap-1 text-2xs text-warning-foreground">
                        <ShieldAlertIcon className="size-3" aria-hidden="true" />
                        <T>Original value expired (daemon restarted or evicted)</T>
                      </div>
                    ) : null}

                    {isExpanded ? (
                      <div className="mt-2 space-y-1 border-t border-border/60 pt-2 text-2xs">
                        <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-1">
                          <span className="text-muted-foreground">
                            <T>Detector</T>
                          </span>
                          <span className="text-foreground">{det.detector}</span>
                          <span className="text-muted-foreground">
                            <T>Location</T>
                          </span>
                          <span className="font-mono text-3xs break-all text-foreground">
                            {formatRecordLocations(det.locations)}
                          </span>
                          <span className="text-muted-foreground">
                            <T>Status</T>
                          </span>
                          <span className="text-success-foreground">
                            {det.allowed ? (
                              <T>Allowlisted</T>
                            ) : shown.expired ? (
                              <T>Expired</T>
                            ) : (
                              <T>Masked</T>
                            )}
                          </span>
                        </div>

                        <div className="flex justify-end pt-1">
                          <button
                            type="button"
                            disabled={actionBusy !== null}
                            data-safe-allow-toggle={det.token}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleToggleAllow(det);
                            }}
                            className="cursor-pointer text-2xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
                          >
                            {det.allowed ? <T>Re-mask this term</T> : <T>Stop masking this</T>}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <p className="mt-3 text-2xs leading-relaxed text-muted-foreground">
            <T>
              Original values live only in RAM on this machine: revealed only when selected or
              focused, and cleared when the daemon restarts. Persistent audit logs store only
              categories, locations, and counts.
            </T>
          </p>
        </aside>
      </div>
    </div>
  );
}
