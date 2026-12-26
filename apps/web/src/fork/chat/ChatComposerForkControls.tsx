import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { SafeDataSettings } from "@t3tools/contracts/safeData";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { intakeSafeSpreadsheets } from "~/safe-xlsx/intake";
import { SafeDatasetChips } from "~/safe-xlsx/SafeDatasetChips";
import { SafeRecordsFooterButton, SafeSpreadsheetButton } from "~/safe-xlsx/SafeSpreadsheetButton";
import type { StagedSafeDataset } from "~/safe-xlsx/store";
import { ComposerContextMeter } from "~/custom-dock/composer-context/ComposerContextMeter";

export const EMPTY_SAFE_DATASETS: ReadonlyArray<StagedSafeDataset> = [];

export interface ChatComposerSafeDataChipsProps {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly datasets: ReadonlyArray<StagedSafeDataset>;
}

export function ChatComposerSafeDataChips(props: ChatComposerSafeDataChipsProps) {
  if (!props.enabled) return null;
  return (
    <SafeDatasetChips
      environmentId={props.environmentId}
      targetKey={props.targetKey}
      datasets={props.datasets}
    />
  );
}

export interface ChatComposerFooterActionsProps {
  readonly attachButton: ReactNode;
  readonly safeDataEnabled: boolean;
  readonly showSafeSpreadsheetButton: boolean;
  readonly safeSpreadsheetDisabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly targetKey: string;
  readonly safeData: SafeDataSettings;
  readonly onThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly onFocusComposer: () => void;
  readonly meterKey: string;
  readonly meterScope: ScopedThreadRef | null;
  readonly canCompact: boolean;
  readonly modelSelection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onCompact: () => void;
}

export function ChatComposerFooterActions(props: ChatComposerFooterActionsProps) {
  const [isSafeDatasetUploading, setIsSafeDatasetUploading] = useState(false);
  const handleSafeSpreadsheetPick = (files: File[]) => {
    if (!props.activeThreadId || isSafeDatasetUploading) return;
    setIsSafeDatasetUploading(true);
    void intakeSafeSpreadsheets({
      environmentId: props.environmentId,
      targetKey: props.targetKey,
      files,
      safeData: props.safeData,
      surface: "safe-button",
    })
      .then((result) => {
        if (result.errorMessage && props.activeThreadId !== null) {
          props.onThreadError(props.activeThreadId, result.errorMessage);
        }
      })
      .finally(() => {
        setIsSafeDatasetUploading(false);
        props.onFocusComposer();
      });
  };
  const handleSafeSpreadsheetPickStable = useStableCallback(handleSafeSpreadsheetPick);

  return (
    <div className="me-2 flex shrink-0 items-center gap-0.5">
      {props.attachButton}
      {props.showSafeSpreadsheetButton ? (
        <SafeSpreadsheetButton
          disabled={props.safeSpreadsheetDisabled}
          busy={isSafeDatasetUploading}
          onPickFiles={handleSafeSpreadsheetPickStable}
        />
      ) : null}
      {props.safeDataEnabled ? (
        <SafeRecordsFooterButton environmentId={props.environmentId} />
      ) : null}
      <ComposerContextMeter
        key={props.meterKey}
        scope={props.meterScope}
        canCompact={props.canCompact}
        modelSelection={props.modelSelection}
        providers={props.providers}
        onCompact={props.onCompact}
      />
    </div>
  );
}
