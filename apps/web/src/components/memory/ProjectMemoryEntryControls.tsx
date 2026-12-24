import type {
  ProjectMemoryArchivedEntry,
  ProjectMemoryEntryId,
} from "@t3tools/contracts/projectMemory";
import { T, useGT } from "gt-react";
import { ArchiveRestoreIcon, LockIcon, PinIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ProjectMemoryPinnedBadge(props: { readonly entryId: ProjectMemoryEntryId }) {
  const gt = useGT();
  return (
    <Badge size="sm" variant="info" data-memory-pinned-badge={props.entryId}>
      <PinIcon aria-hidden />
      {gt({ context: "project memory entry state" })`Pinned`}
    </Badge>
  );
}

export function ProjectMemoryRollbackLockedBadge(props: {
  readonly entryId: ProjectMemoryEntryId;
}) {
  return (
    <Badge size="sm" variant="warning" data-memory-rollback-locked={props.entryId}>
      <LockIcon aria-hidden />
      <T>Locked after rollback</T>
    </Badge>
  );
}

export function ProjectMemoryRestoreButton(props: {
  readonly entry: ProjectMemoryArchivedEntry;
  readonly canMutate: boolean;
  readonly isBusy: boolean;
  readonly onRestore: (entry: ProjectMemoryArchivedEntry) => void;
}) {
  const gt = useGT();
  const isRollbackReverted = props.entry.archiveReason === "rollback_reverted";
  const button = (
    <Button
      size="xs"
      variant="outline"
      disabled={!props.canMutate || props.isBusy || isRollbackReverted}
      onClick={() => props.onRestore(props.entry)}
      data-memory-restore-entry={props.entry.id}
    >
      <ArchiveRestoreIcon aria-hidden />
      <T>Restore</T>
    </Button>
  );
  if (!isRollbackReverted) return button;
  return (
    <SharedTooltipTrigger
      label={gt`Locked by checkpoint rollback and cannot be restored.`}
      render={
        <span
          tabIndex={0}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      {button}
    </SharedTooltipTrigger>
  );
}
