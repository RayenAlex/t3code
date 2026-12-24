import {
  isProtectedSpreadsheetFile,
  isSafeIngestSupportedSpreadsheetFile,
  type SafeDataSettings,
} from "@t3tools/contracts/safeData";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource as m, msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { isSafeDataApiError, isSafeDataUnavailableError, safeDataApi } from "./api";
import { useSafeDatasetStore, type StagedSafeDataset } from "./store";

export type SafeDataIntakeSurface = "drop" | "paperclip" | "paste" | "safe-button" | "at-file";

export interface PartitionedIntakeFiles {
  readonly safeXlsxFiles: ReadonlyArray<File>;
  readonly blockedSiblingFiles: ReadonlyArray<File>;
  readonly standardFiles: ReadonlyArray<File>;
}

export function partitionIntakeFiles(
  files: ReadonlyArray<File>,
  safeData: Pick<SafeDataSettings, "enabled" | "blockProtectedSpreadsheets">,
): PartitionedIntakeFiles {
  if (!safeData.enabled) {
    return {
      safeXlsxFiles: [],
      blockedSiblingFiles: [],
      standardFiles: files,
    };
  }

  const safeXlsxFiles: File[] = [];
  const blockedSiblingFiles: File[] = [];
  const standardFiles: File[] = [];

  for (const file of files) {
    if (isSafeIngestSupportedSpreadsheetFile(file.name, file.type)) {
      safeXlsxFiles.push(file);
      continue;
    }
    if (
      isProtectedSpreadsheetFile(file.name, file.type, {
        blockProtectedSpreadsheets: safeData.blockProtectedSpreadsheets,
      })
    ) {
      blockedSiblingFiles.push(file);
      continue;
    }
    standardFiles.push(file);
  }

  return { safeXlsxFiles, blockedSiblingFiles, standardFiles };
}

function recordInterceptBestEffort(input: {
  readonly environmentId: EnvironmentId;
  readonly filename: string;
  readonly reason: string;
  readonly surface: SafeDataIntakeSurface;
}): void {
  void safeDataApi
    .recordIntercept(input.environmentId, {
      filename: input.filename,
      reason: input.reason,
      surface: input.surface,
      agent: "composer",
    })
    .then(() => {
      useSafeDatasetStore.getState().bumpRecordCount(input.environmentId, 1);
    })
    .catch(() => undefined);
}

export function reportBlockedProtectedSpreadsheet(input: {
  readonly environmentId: EnvironmentId;
  readonly fileName: string;
  readonly surface: SafeDataIntakeSurface;
}): string {
  const message = m(
    msg`'${{ name: input.fileName }}' is blocked in Safe Data protection mode. Convert it to .xlsx and upload via the Safe Spreadsheet shield instead.`,
  );
  toastManager.add({
    type: "error",
    title: m(msg("Protected spreadsheet blocked")),
    description: message,
    data: { hideCopyButton: true },
  });
  recordInterceptBestEffort({
    environmentId: input.environmentId,
    filename: input.fileName,
    reason: "unsupported_protected_spreadsheet",
    surface: input.surface,
  });
  return message;
}

export function reportAtFileSpreadsheetBlocked(input: {
  readonly environmentId: EnvironmentId;
  readonly path: string;
}): void {
  const filename = input.path.split(/[/\\]/).at(-1) || input.path;
  const isXlsx = isSafeIngestSupportedSpreadsheetFile(filename);
  toastManager.add({
    type: "warning",
    title: isXlsx
      ? m(msg("Use Safe Spreadsheet instead of @file"))
      : m(msg("Protected spreadsheet blocked")),
    description: isXlsx
      ? m(
          msg`'${{ name: filename }}' cannot be referenced directly via @file while Safe Data protection is active. Drop it into the composer or use the Safe Spreadsheet button.`,
        )
      : m(
          msg`'${{ name: filename }}' is blocked by Safe Data protection. Convert it to .xlsx and ingest it through the Safe Spreadsheet button.`,
        ),
    data: { hideCopyButton: true },
  });
  recordInterceptBestEffort({
    environmentId: input.environmentId,
    filename,
    reason: isXlsx ? "at_file_xlsx_intercept" : "at_file_protected_spreadsheet_intercept",
    surface: "at-file",
  });
}

export async function intakeSafeSpreadsheets(input: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly files: ReadonlyArray<File>;
  readonly safeData: Pick<
    SafeDataSettings,
    "enabled" | "defaultTier" | "blockProtectedSpreadsheets"
  >;
  readonly surface: SafeDataIntakeSurface;
}): Promise<{
  readonly uploaded: ReadonlyArray<StagedSafeDataset>;
  readonly errorMessage: string | null;
}> {
  const uploaded: StagedSafeDataset[] = [];
  let errorMessage: string | null = null;
  const store = useSafeDatasetStore.getState();

  for (const file of input.files) {
    if (!isSafeIngestSupportedSpreadsheetFile(file.name, file.type)) {
      errorMessage = reportBlockedProtectedSpreadsheet({
        environmentId: input.environmentId,
        fileName: file.name,
        surface: input.surface,
      });
      continue;
    }

    try {
      let dataset = await safeDataApi.uploadDataset(input.environmentId, file);
      if (input.safeData.defaultTier === "L2" && dataset.tier !== "L2") {
        dataset = await safeDataApi.updateDatasetPolicy(input.environmentId, dataset.datasetId, {
          tier: "L2",
        });
      }
      const staged: StagedSafeDataset = {
        datasetId: dataset.datasetId,
        filename: dataset.filename,
        tier: dataset.tier,
        totalRows: dataset.totalRows,
        maskedCount: null,
        auditRecordId: dataset.audit_record_id,
        warnings: dataset.formula_warnings,
      };
      store.addDataset(input.targetKey, staged);
      store.bumpRecordCount(input.environmentId, 1);
      uploaded.push(staged);
      toastManager.add({
        type: "success",
        title: m(msg`Safe dataset ready: ${{ name: staged.filename }}`),
        description:
          staged.tier === "L1"
            ? m(msg`${{ rows: staged.totalRows }} rows · L1 zero-egress Vault isolated`)
            : m(msg`${{ rows: staged.totalRows }} rows · L2 cascade masking ready`),
        data: { hideCopyButton: true },
      });
    } catch (error) {
      const unreachable = isSafeDataUnavailableError(error);
      const detail =
        isSafeDataApiError(error) || error instanceof Error
          ? error.message
          : m(msg("Safe Data ingestion failed."));
      errorMessage = unreachable
        ? m(
            msg`Safe Data daemon is unreachable. '${{ name: file.name }}' was blocked (fail-closed) and not uploaded as a plain attachment.`,
          )
        : detail;
      toastManager.add({
        type: "error",
        title: unreachable
          ? m(msg("Safe Data daemon unreachable (fail-closed)"))
          : m(msg`Could not ingest '${{ name: file.name }}'`),
        description: detail,
        data: { hideCopyButton: true },
      });
    }
  }

  return { uploaded, errorMessage };
}
