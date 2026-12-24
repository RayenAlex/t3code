import {
  PROJECT_MEMORY_MAX_IMPORT_BYTES,
  type ProjectMemoryImportStrategy,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import { T, useGT, Var } from "gt-react";
import { UploadIcon } from "lucide-react";
import type { ChangeEvent } from "react";
import { useRef, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { formatProjectMemoryBytes } from "./projectMemoryPanel.logic";

export interface ProjectMemoryImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly expectedRevision: number;
  readonly busy: boolean;
  readonly onSubmit: (input: {
    readonly markdown: string;
    readonly strategy: ProjectMemoryImportStrategy;
  }) => Promise<boolean>;
}

export function ProjectMemoryImportDialog(props: ProjectMemoryImportDialogProps) {
  const gt = useGT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [strategy, setStrategy] = useState<ProjectMemoryImportStrategy>("merge");
  const [fileError, setFileError] = useState<string | null>(null);

  const trimmed = markdown.trim();
  const byteLength = utf8ByteLength(markdown);
  const exceedsBudget = byteLength > PROJECT_MEMORY_MAX_IMPORT_BYTES;
  const canSubmit = !props.busy && trimmed.length > 0 && !exceedsBudget;

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setFileError(null);
    }
    props.onOpenChange(open);
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > PROJECT_MEMORY_MAX_IMPORT_BYTES) {
      setFileError(
        gt`Selected file exceeds the ${{ limit: formatProjectMemoryBytes(PROJECT_MEMORY_MAX_IMPORT_BYTES) }} import limit.`,
      );
      return;
    }
    setFileError(null);
    const content = await file.text();
    setMarkdown(content);
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const ok = await props.onSubmit({ markdown: trimmed, strategy });
    if (ok) {
      setMarkdown("");
      setFileError(null);
      props.onOpenChange(false);
    }
  };

  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Import managed Markdown</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Paste exported Project Memory Markdown or load a .md file. Expected revision v
              <Var>{props.expectedRevision}</Var> is verified atomically before applying changes.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ToggleGroup
                variant="segmented"
                value={[strategy]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "merge" || next === "replace") {
                    setStrategy(next);
                  }
                }}
              >
                <Toggle value="merge">
                  <T>Merge</T>
                </Toggle>
                <Toggle value="replace">
                  <T>Replace active</T>
                </Toggle>
              </ToggleGroup>
              <Badge size="sm" variant="outline">
                {gt`v${{ revision: props.expectedRevision }}`}
              </Badge>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,text/markdown,text/plain"
                className="hidden"
                onChange={(event) => void handleFileChange(event)}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={props.busy}
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadIcon aria-hidden />
                <T>Choose .md file</T>
              </Button>
            </div>
          </div>

          <Textarea
            rows={10}
            size="sm"
            value={markdown}
            disabled={props.busy}
            aria-label={gt`Managed project memory Markdown`}
            placeholder={gt`<!-- t3-project-memory:v1 ... -->\n## DECISIONS\n### [entry-id] Title`}
            onChange={(event) => {
              setFileError(null);
              setMarkdown(event.target.value);
            }}
          />

          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {strategy === "replace" ? (
                <T>Existing active entries not in the import will be archived.</T>
              ) : (
                <T>
                  New or updated entries will be merged without archiving existing active entries.
                </T>
              )}
            </span>
            <span className="shrink-0 font-mono tabular-nums">
              {formatProjectMemoryBytes(byteLength)} /{" "}
              {formatProjectMemoryBytes(PROJECT_MEMORY_MAX_IMPORT_BYTES)}
            </span>
          </div>

          {exceedsBudget ? (
            <p className="text-xs text-destructive-foreground">
              <T>Markdown exceeds the maximum allowed import size.</T>
            </p>
          ) : null}
          {fileError ? <p className="text-xs text-destructive-foreground">{fileError}</p> : null}
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={props.busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <DialogAction size="sm" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {props.busy ? <T>Importing…</T> : <T>Import Markdown</T>}
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
