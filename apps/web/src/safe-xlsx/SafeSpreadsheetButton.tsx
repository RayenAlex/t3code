import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { type Ref, useRef, useState } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useSafeDatasetStore } from "./store";

function SafeSpreadsheetInput({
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

export function SafeRecordsFooterButton({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const recordCount = useSafeDatasetStore(
    (state) => state.recordCountByEnvironmentId[environmentId] ?? 0,
  );
  const openRecordsPanel = useSafeDatasetStore((state) => state.openRecordsPanel);

  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      data-safe-records-trigger="true"
      aria-label={gt`Open masking records`}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => openRecordsPanel({ environmentId })}
    >
      <ShieldCheckIcon className="size-3.5 text-success-foreground" aria-hidden="true" />
      <span className="text-success-foreground">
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
