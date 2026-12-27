import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { type Ref, use, useRef, useState } from "react";

import { ComposerAttachMenuAfterClose } from "~/components/chat/ComposerAttachmentStrip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Button } from "~/components/ui/button";
import { MenuItem, MenuItemLabel, MenuSeparator } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useSafeDatasetStore } from "./store";

export function SafeSpreadsheetInput({
  ref,
  onPickFiles,
}: {
  readonly ref: Ref<HTMLInputElement>;
  readonly onPickFiles: (files: File[]) => void;
}) {
  return (
    <input
      ref={ref}
      type="file"
      accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      multiple
      className="hidden"
      data-safe-xlsx-input="true"
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (files.length > 0) {
          onPickFiles(files);
        }
      }}
    />
  );
}

export function SafeSpreadsheetButton({
  disabled = false,
  busy = false,
  onPickFiles,
}: {
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly onPickFiles: (files: File[]) => void;
}) {
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [hovered, setHovered] = useState(false);

  return (
    <>
      <SafeSpreadsheetInput ref={inputRef} onPickFiles={onPickFiles} />
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            disabled={disabled || busy}
            data-safe-xlsx-trigger="true"
            aria-label={gt`Safe spreadsheet (.xlsx)`}
            onPointerDown={(event) => event.preventDefault()}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onClick={() => inputRef.current?.click()}
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
              "border-success/35 bg-success/10 text-success-foreground",
              hovered && "bg-success/15",
            )}
          />
        }
        label={<T>Upload sensitive .xlsx directly to local safe-data-daemon (default L1)</T>}
      >
        {busy ? (
          <Spinner size="xs" aria-hidden="true" />
        ) : (
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="max-sm:sr-only">
          <T>Safe Sheet</T>
        </span>
      </SharedTooltipTrigger>
    </>
  );
}

export function SafeSpreadsheetMenuItem({
  disabled = false,
  busy = false,
  separated = false,
  onPick,
}: {
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly separated?: boolean | undefined;
  readonly onPick: () => void;
}) {
  const gt = useGT();
  const runAfterClose = use(ComposerAttachMenuAfterClose);
  return (
    <>
      {separated ? <MenuSeparator /> : null}
      <MenuItem
        data-safe-xlsx-trigger="menu"
        disabled={disabled || busy}
        onClick={() => {
          if (runAfterClose === null) onPick();
          else runAfterClose(onPick);
        }}
      >
        {busy ? (
          <Spinner size="xs" aria-hidden="true" />
        ) : (
          <ShieldCheckIcon className="text-success-foreground" aria-hidden="true" />
        )}
        <span className="flex min-w-0 flex-col gap-0.5">
          <MenuItemLabel>{gt`Safe spreadsheet (.xlsx)`}</MenuItemLabel>
          <span className="text-2xs text-secondary-label">
            <T>Masked locally by the safe-data daemon (L1 by default)</T>
          </span>
        </span>
      </MenuItem>
    </>
  );
}

function useSafeRecords(environmentId: EnvironmentId) {
  const recordCount = useSafeDatasetStore(
    (state) => state.recordCountByEnvironmentId[environmentId] ?? 0,
  );
  const openRecordsPanel = useSafeDatasetStore((state) => state.openRecordsPanel);
  return { recordCount, openRecordsPanel };
}

export function SafeRecordsMenuItem({
  environmentId,
  separated = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly separated?: boolean | undefined;
}) {
  const gt = useGT();
  const { recordCount, openRecordsPanel } = useSafeRecords(environmentId);
  return (
    <>
      {separated ? <MenuSeparator /> : null}
      <MenuItem
        data-safe-records-trigger="menu"
        aria-label={
          recordCount > 0 ? gt`Masking records (${{ recordCount }})` : gt`Open masking records`
        }
        onClick={() => openRecordsPanel({ environmentId })}
      >
        <ShieldCheckIcon className="text-success-foreground" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <MenuItemLabel>
            <T>Masking records</T>
          </MenuItemLabel>
          <span className="text-2xs text-secondary-label">
            <T>View and search masked fields</T>
          </span>
        </span>
        {recordCount > 0 ? (
          <span className="shrink-0 rounded-full bg-success/15 px-1.5 text-2xs leading-4 font-semibold text-success-foreground tabular-nums">
            {recordCount}
          </span>
        ) : null}
      </MenuItem>
    </>
  );
}

export function SafeRecordsFooterButton({
  environmentId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly compact?: boolean | undefined;
}) {
  const gt = useGT();
  const { recordCount, openRecordsPanel } = useSafeRecords(environmentId);
  const label =
    recordCount > 0 ? gt`Masking records (${{ recordCount }})` : gt`Open masking records`;
  if (compact) {
    return (
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-safe-records-trigger="tray"
        aria-label={label}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => openRecordsPanel({ environmentId })}
      >
        <ShieldCheckIcon
          className={recordCount > 0 ? "text-success-foreground" : "text-success-foreground/70"}
          aria-hidden="true"
        />
        {recordCount > 0 ? (
          <span className="text-2xs font-semibold text-success-foreground tabular-nums">
            {recordCount}
          </span>
        ) : null}
      </Button>
    );
  }
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      data-safe-records-trigger="true"
      aria-label={label}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => openRecordsPanel({ environmentId })}
    >
      <ShieldCheckIcon className="size-3.5 text-success-foreground" aria-hidden="true" />
      <span className="text-success-foreground @max-[30rem]/context-footer:hidden">
        {recordCount > 0 ? (
          <T>
            Masking records (<Var>{recordCount}</Var>)
          </T>
        ) : (
          <T>Masking records</T>
        )}
      </span>
    </Button>
  );
}
