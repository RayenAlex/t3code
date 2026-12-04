import { T, useGT } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { MaskingRecordsPanel } from "./MaskingRecordsPanel";
import { useSafeDatasetStore } from "./store";

export function MaskingRecordsDialog() {
  const gt = useGT();
  const panelOpen = useSafeDatasetStore((state) => state.panelOpen);
  const panelEnvironmentId = useSafeDatasetStore((state) => state.panelEnvironmentId);
  const initialRecordId = useSafeDatasetStore((state) => state.initialRecordId);
  const initialDatasetId = useSafeDatasetStore((state) => state.initialDatasetId);
  const closeRecordsPanel = useSafeDatasetStore((state) => state.closeRecordsPanel);

  return (
    <Dialog
      open={panelOpen && panelEnvironmentId !== null}
      onOpenChange={(open) => {
        if (!open) closeRecordsPanel();
      }}
    >
      <DialogPopup className="max-w-5xl" aria-label={gt`Safe Data & Masking Records`}>
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <ShieldCheckIcon className="size-4 text-success-foreground" aria-hidden="true" />
              <T>Safe Data & Masking Audit</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Inspect masked database queries, zero-egress exports, and pending spreadsheet staging
              diffs.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {panelEnvironmentId !== null ? (
            <MaskingRecordsPanel
              environmentId={panelEnvironmentId}
              initialRecordId={initialRecordId}
              initialDatasetId={initialDatasetId}
            />
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
