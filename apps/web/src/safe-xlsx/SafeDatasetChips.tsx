import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SafeDataTier } from "@t3tools/contracts/safeData";
import { T, useGT, useMessages, Var, msg } from "gt-react";
import { AlertTriangleIcon, ShieldCheckIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { isSafeDataApiError, safeDataApi } from "./api";
import { useSafeDatasetStore, type StagedSafeDataset } from "./store";

export function SafeDatasetChips({
  environmentId,
  targetKey,
  datasets,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly datasets: ReadonlyArray<StagedSafeDataset>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busyDatasetIds, setBusyDatasetIds] = useState<ReadonlySet<string>>(() => new Set());
  const updateDatasetTier = useSafeDatasetStore((state) => state.updateDatasetTier);
  const removeDataset = useSafeDatasetStore((state) => state.removeDataset);
  const openRecordsPanel = useSafeDatasetStore((state) => state.openRecordsPanel);

  if (datasets.length === 0) return null;

  const setDatasetBusy = (datasetId: string, busy: boolean) => {
    setBusyDatasetIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(datasetId);
      else next.delete(datasetId);
      return next;
    });
  };

  const handleToggleTier = (dataset: StagedSafeDataset) => {
    if (busyDatasetIds.has(dataset.datasetId)) return;
    const nextTier: SafeDataTier = dataset.tier === "L1" ? "L2" : "L1";
    setDatasetBusy(dataset.datasetId, true);
    void safeDataApi
      .updateDatasetPolicy(environmentId, dataset.datasetId, { tier: nextTier })
      .then((updated) => {
        updateDatasetTier(targetKey, dataset.datasetId, updated.tier);
      })
      .catch((error: unknown) => {
        const message =
          isSafeDataApiError(error) || error instanceof Error
            ? error.message
            : m(msg("Could not switch dataset tier."));
        toastManager.add({
          type: "error",
          title: m(msg("Failed to update dataset mode")),
          description: message,
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        setDatasetBusy(dataset.datasetId, false);
      });
  };

  const handleRemove = (dataset: StagedSafeDataset) => {
    if (busyDatasetIds.has(dataset.datasetId)) return;
    setDatasetBusy(dataset.datasetId, true);
    void safeDataApi
      .deleteDataset(environmentId, dataset.datasetId)
      .then(() => {
        removeDataset(targetKey, dataset.datasetId);
      })
      .catch((error: unknown) => {
        if (isSafeDataApiError(error) && error.status === 404) {
          removeDataset(targetKey, dataset.datasetId);
          return;
        }
        const message =
          isSafeDataApiError(error) || error instanceof Error
            ? error.message
            : m(msg("Could not delete dataset from local Vault."));
        toastManager.add({
          type: "error",
          title: m(msg("Could not clean up safe dataset")),
          description: message,
          data: { hideCopyButton: true },
        });
      })
      .finally(() => {
        setDatasetBusy(dataset.datasetId, false);
      });
  };

  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-1.5" data-safe-dataset-chips="true">
      {datasets.map((dataset) => {
        const isBusy = busyDatasetIds.has(dataset.datasetId);
        return (
          <div
            key={dataset.datasetId}
            data-safe-dataset-chip={dataset.datasetId}
            className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-success/35 bg-success/10 px-2.5 py-1 text-xs text-foreground"
          >
            {isBusy ? (
              <Spinner size="xs" aria-hidden="true" />
            ) : (
              <ShieldCheckIcon
                className="size-3.5 shrink-0 text-success-foreground"
                aria-hidden="true"
              />
            )}
            <span className="max-w-48 truncate font-semibold">{dataset.filename}</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {dataset.tier === "L1" ? (
                <T>
                  <Var>{dataset.totalRows.toLocaleString()}</Var> rows · L1 zero-egress
                </T>
              ) : dataset.maskedCount !== null ? (
                <T>
                  <Var>{dataset.totalRows.toLocaleString()}</Var> rows ·{" "}
                  <Var>{dataset.maskedCount}</Var> masked
                </T>
              ) : (
                <T>
                  <Var>{dataset.totalRows.toLocaleString()}</Var> rows · L2 cascade
                </T>
              )}
            </span>
            {dataset.warnings.length > 0 ? (
              <SharedTooltipTrigger
                render={<span className="inline-flex items-center text-warning-foreground" />}
                label={dataset.warnings.join("\n")}
              >
                <AlertTriangleIcon className="size-3" aria-hidden="true" />
              </SharedTooltipTrigger>
            ) : null}
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  disabled={isBusy}
                  data-safe-chip-tier={dataset.datasetId}
                  onClick={() => handleToggleTier(dataset)}
                  className="cursor-pointer rounded border border-success/40 bg-background px-1.5 py-0.5 font-mono text-3xs font-semibold text-success-foreground hover:bg-success/15 disabled:opacity-50"
                />
              }
              label={<T>Switch between L1 (zero-egress) and L2 (masked extraction)</T>}
            >
              {dataset.tier}
            </SharedTooltipTrigger>
            <button
              type="button"
              data-safe-chip-details={dataset.datasetId}
              onClick={() =>
                openRecordsPanel({
                  environmentId,
                  recordId: dataset.auditRecordId,
                  datasetId: dataset.datasetId,
                })
              }
              className="cursor-pointer px-0.5 text-2xs font-medium text-success-foreground hover:underline"
            >
              <T>Details</T>
            </button>
            <button
              type="button"
              disabled={isBusy}
              data-safe-chip-remove={dataset.datasetId}
              aria-label={gt`Remove and purge Vault dataset`}
              onClick={() => handleRemove(dataset)}
              className="inline-flex cursor-pointer items-center rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
