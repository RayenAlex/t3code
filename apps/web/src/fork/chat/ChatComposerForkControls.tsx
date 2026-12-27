import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { SafeDataSettings } from "@t3tools/contracts/safeData";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ReactNode, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { intakeSafeSpreadsheets } from "~/safe-xlsx/intake";
import { SafeDatasetChips } from "~/safe-xlsx/SafeDatasetChips";
import {
  SafeRecordsFooterButton,
  SafeRecordsMenuItem,
  SafeSpreadsheetMenuItem,
} from "~/safe-xlsx/SafeSpreadsheetButton";
import { MenuSeparator } from "~/components/ui/menu";
import type { StagedSafeDataset } from "~/safe-xlsx/store";
import { ComposerContextMeter } from "~/custom-dock/composer-context/ComposerContextMeter";
import type { ComposerTrayState } from "~/custom-dock/host/composerTraySlots";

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
  /** Takes the partner pet's avatar, which follows the attach button. */
  readonly partnerSlotRef?: ((element: HTMLSpanElement | null) => void) | undefined;
  /** Takes the footer anchor the context meter renders into while the tray has no slot for it. */
  readonly inlineContextSlotRef: (element: HTMLSpanElement | null) => void;
  /** The masking records entry while the tray gives it no slot. */
  readonly safeRecords?: ReactNode | undefined;
}

export function ChatComposerFooterActions(props: ChatComposerFooterActionsProps) {
  return (
    <div className="me-2 flex shrink-0 items-center gap-0.5">
      {props.attachButton}
      {props.partnerSlotRef === undefined ? null : (
        <span
          ref={props.partnerSlotRef}
          data-chat-composer-partner-slot="footer"
          className="contents"
        />
      )}
      {props.safeRecords}
      <span
        data-chat-composer-context-slot="inline"
        className="contents"
        ref={props.inlineContextSlotRef}
      />
    </div>
  );
}

export interface SafeSpreadsheetIntakeOptions {
  readonly activeThreadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly safeData: SafeDataSettings;
  readonly onThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly onFocusComposer: () => void;
}

export function useSafeSpreadsheetIntake(props: SafeSpreadsheetIntakeOptions) {
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pickFiles = useStableCallback((files: File[]) => {
    const threadId = props.activeThreadId;
    if (threadId === null || busy) return;
    setBusy(true);
    void intakeSafeSpreadsheets({
      environmentId: props.environmentId,
      targetKey: props.targetKey,
      files,
      safeData: props.safeData,
      surface: "safe-button",
    })
      .then((result) => {
        if (result.errorMessage) props.onThreadError(threadId, result.errorMessage);
      })
      .finally(() => {
        setBusy(false);
        props.onFocusComposer();
      });
  });
  const openPicker = useStableCallback(() => inputRef.current?.click());
  return { busy, inputRef, pickFiles, openPicker };
}

export type SafeSpreadsheetIntake = ReturnType<typeof useSafeSpreadsheetIntake>;

export function ChatComposerSafeDataMenuItems({
  environmentId,
  spreadsheet,
}: {
  readonly environmentId: EnvironmentId;
  readonly spreadsheet: {
    readonly busy: boolean;
    readonly disabled: boolean;
    readonly onPick: () => void;
  } | null;
}) {
  return (
    <>
      <MenuSeparator />
      {spreadsheet === null ? null : <SafeSpreadsheetMenuItem {...spreadsheet} />}
      <SafeRecordsMenuItem environmentId={environmentId} separated={spreadsheet === null} />
    </>
  );
}

export interface ChatComposerTraySlotsProps {
  readonly tray: ComposerTrayState;
  readonly inlineContextSlot: HTMLElement | null;
  readonly safeDataEnabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly meterKey: string;
  readonly meterScope: ScopedThreadRef | null;
  readonly canCompact: boolean;
  readonly modelSelection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onCompact: () => void;
}

export function ChatComposerTraySlots(props: ChatComposerTraySlotsProps) {
  const inTray = props.tray.slots.context !== null;
  const contextTarget = props.tray.slots.context ?? props.inlineContextSlot;
  const safeRecordsTarget =
    props.safeDataEnabled && props.tray.slots.safeRecords !== null
      ? props.tray.slots.safeRecords
      : null;
  if (contextTarget === null && safeRecordsTarget === null) return null;
  return (
    <>
      {contextTarget === null
        ? null
        : createPortal(
            <ComposerContextMeter
              key={props.meterKey}
              scope={props.meterScope}
              canCompact={props.canCompact}
              modelSelection={props.modelSelection}
              providers={props.providers}
              onCompact={props.onCompact}
              placement={inTray ? "tray" : "inline"}
            />,
            contextTarget,
          )}
      {safeRecordsTarget === null
        ? null
        : createPortal(
            <SafeRecordsFooterButton compact environmentId={props.environmentId} />,
            safeRecordsTarget,
          )}
    </>
  );
}
