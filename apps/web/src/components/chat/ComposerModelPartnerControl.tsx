import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ModelPartnerPreset, ModelPartnerPresetId } from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, HandshakeIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type Ref, useContext, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { COLUMN_ROW } from "./ComposerModelEffort";
import { ModelPartnerPresetEditor } from "./ModelPartnerPresetEditor";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  describeModelPartner,
  isModelPartnerPresetActive,
  type ModelPartnerCatalog,
  type ModelPartnerPresetDraft,
  modelPartnerSummary,
} from "./modelPartner.logic";
import { deleteModelPartnerPreset, saveModelPartnerPreset } from "./modelPartnerActions";
import type { ComposerModelPartner } from "./useComposerModelPartner";

type EditingPresetState = {
  readonly key: number;
  readonly preset: ModelPartnerPreset | null;
} | null;

/** Where focus goes once the control that takes it is drawn again. */
type FocusRequest =
  | { readonly kind: "list" }
  | { readonly kind: "delete"; readonly id: ModelPartnerPresetId };

function PartnerRow({
  ref,
  ...props
}: {
  readonly ref?: Ref<HTMLDivElement> | undefined;
  readonly checked: boolean;
  /** Spoken for the row: its name, badges and summary with the separators the layout draws. */
  readonly ariaLabel: string;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly badge?: ReactNode;
  readonly onPick: () => void;
  readonly onEdit?: (() => void) | undefined;
  readonly editLabel?: string | undefined;
  readonly onDelete?: (() => void) | undefined;
  readonly deleteLabel?: string | undefined;
  /** Names its Delete button, so focus can be brought back to it. */
  readonly deleteId?: ModelPartnerPresetId | undefined;
  readonly actionsDisabled?: boolean | undefined;
}) {
  return (
    <div ref={ref} className="flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        role="radio"
        aria-checked={props.checked}
        aria-label={props.ariaLabel}
        data-partner-row
        // The row yields to its actions; at full width it pushed them past the popup's clip.
        className={cn(COLUMN_ROW, "h-auto min-h-8 w-auto min-w-0 flex-1 shrink py-1")}
        onClick={props.onPick}
      >
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">{props.title}</span>
            {props.badge}
          </span>
          <span className="min-w-0 truncate text-muted-foreground text-xs">
            {props.description}
          </span>
        </span>
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {props.checked ? <CheckIcon aria-hidden="true" className="size-3.5" /> : null}
        </span>
      </button>
      {props.onEdit || props.onDelete ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {props.onEdit ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={props.editLabel}
              disabled={props.actionsDisabled}
              onClick={props.onEdit}
            >
              <PencilIcon />
            </Button>
          ) : null}
          {props.onDelete ? (
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              aria-label={props.deleteLabel}
              data-partner-delete-id={props.deleteId}
              disabled={props.actionsDisabled}
              onClick={props.onDelete}
            >
              <Trash2Icon />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Asks once more before a preset is removed, in the place of its row. */
function RemovePartnerBar(props: {
  readonly name: string;
  readonly removing: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Remove ${{ name: props.name }}?`}
      className="flex min-h-8 min-w-0 items-center gap-1.5 rounded-sm border border-destructive/24 bg-destructive/6 px-2 py-1"
      data-partner-remove="true"
    >
      <span className="min-w-0 flex-1 truncate text-xs" dir="auto">
        {gt`Remove "${{ name: props.name }}"?`}
      </span>
      <Button
        size="xs"
        variant="ghost"
        disabled={props.removing}
        autoFocus
        onClick={props.onCancel}
      >
        <T>Cancel</T>
      </Button>
      <Button size="xs" variant="destructive" disabled={props.removing} onClick={props.onConfirm}>
        <T>Remove</T>
      </Button>
    </div>
  );
}

/** Up and Down move between the partner rows, as in a radio group. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-partner-row]:not(:disabled)"),
  );
  const index = rows.findIndex((row) => row === event.target);
  const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (index < 0 || next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

function ModelPartnerPickerBody(props: {
  readonly environmentId: EnvironmentId;
  readonly partner: ComposerModelPartner;
  readonly catalog: ModelPartnerCatalog;
  readonly canEditPresets: boolean;
  readonly onOpenEditor: (preset: ModelPartnerPreset | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { partner } = props;
  const [confirmDeleteId, setConfirmDeleteId] = useState<ModelPartnerPresetId | null>(null);
  // True while a removal is on its way to the server so list actions wait for it to settle.
  const [writing, setWriting] = useState(false);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const onOpenEditor = (preset: ModelPartnerPreset | null) => {
    if (rootRef.current === null) return;
    setConfirmDeleteId(null);
    props.onOpenEditor(preset);
  };
  const onClose = () => {
    if (rootRef.current === null) return;
    setConfirmDeleteId(null);
    props.onClose();
  };
  // Focus asked for is given as the control that takes it is drawn: the Delete button that a
  // cancelled question put back, or the first row after a removal.
  const focusListWhenDrawn = (node: HTMLElement | null) => {
    if (node === null || focusRequest?.kind !== "list") return;
    setFocusRequest(null);
    node.querySelector<HTMLElement>("[data-partner-row]")?.focus();
  };
  const focusDeleteWhenDrawn = (id: ModelPartnerPresetId) => (node: HTMLElement | null) => {
    if (node === null || focusRequest?.kind !== "delete" || focusRequest.id !== id) return;
    setFocusRequest(null);
    node.querySelector<HTMLElement>("[data-partner-delete-id]")?.focus();
  };
  // The row that held focus is gone, so the list takes it back.
  const focusList = () =>
    listRef.current?.querySelector<HTMLElement>("[data-partner-row]")?.focus();
  const defaultPreset = partner.presets.find((preset) => preset.id === partner.defaultPresetId);
  // A thread keeps the preset as it was bound, so one edited since is shown as it runs, apart from
  // its preset; a checkmark on the preset would name models the thread does not run.
  const detachedPartner =
    partner.activePartner !== null &&
    !partner.presets.some((preset) => isModelPartnerPresetActive(preset, partner.activePartner))
      ? partner.activePartner
      : null;
  const detached =
    detachedPartner === null ? null : describeModelPartner(detachedPartner, props.catalog, m);

  /** Removes `preset`, then tells the view that asked, unless another has taken its place. */
  const remove = (preset: ModelPartnerPreset, onRemoved: () => void): Promise<void> => {
    const view = rootRef.current;
    // The control that asked is about to wait disabled. Left focused, the browser drops focus to
    // the page as it is disabled, and the popover then takes focus back on the next frame, over
    // the row the list is given once the change settles.
    view?.closest<HTMLElement>("[data-slot='popover-popup']")?.focus();
    setWriting(true);
    return deleteModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      preset,
      resolve: m,
    }).then(
      () => {
        if (rootRef.current !== view) return;
        setConfirmDeleteId(null);
        setWriting(false);
        onRemoved();
      },
      // The toast said why; the question stays where it was so it can be answered again.
      (error: unknown) => {
        if (rootRef.current === view) setWriting(false);
        return Promise.reject(error);
      },
    );
  };

  return (
    <div
      ref={rootRef}
      className="grid w-full min-w-0 grid-cols-1 gap-1 p-1.5"
      data-model-partner-picker="true"
    >
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5">
        <span className="font-medium text-muted-foreground text-xs">
          <T>Model partner</T>
        </span>
        {props.canEditPresets ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`New model partner`}
            disabled={writing}
            onClick={() => onOpenEditor(null)}
          >
            <PlusIcon />
          </Button>
        ) : null}
      </div>
      <div
        ref={(node) => {
          listRef.current = node;
          focusListWhenDrawn(node);
        }}
        role="radiogroup"
        aria-label={gt`Model partner`}
        onKeyDown={moveBetweenRows}
        className="grid gap-0.5"
      >
        <PartnerRow
          checked={partner.activePartner === null}
          ariaLabel={gt`Solo. One model handles the whole turn`}
          title={gt`Solo`}
          description={gt`One model handles the whole turn`}
          onPick={() => {
            partner.selectPartner(null);
            onClose();
          }}
        />
        {detachedPartner !== null && detached !== null ? (
          <PartnerRow
            checked
            ariaLabel={[detachedPartner.name, `${detached.summary} · ${detached.detail}`].join(
              " · ",
            )}
            title={detachedPartner.name}
            description={`${detached.summary} · ${detached.detail}`}
            onPick={() => {
              partner.selectPartner(detachedPartner);
              onClose();
            }}
          />
        ) : null}
        {partner.presets.map((preset) => {
          const availability = partner.availabilityOf(preset);
          const description = describeModelPartner(preset, props.catalog, m);
          const isDefault = preset.id === partner.defaultPresetId;
          const isUnavailable = availability.status === "unavailable";
          if (confirmDeleteId === preset.id) {
            return (
              <RemovePartnerBar
                key={preset.id}
                name={preset.name}
                removing={writing}
                onCancel={() => {
                  // The question took the row's Delete button away, so that is where focus returns.
                  setFocusRequest({ kind: "delete", id: preset.id });
                  setConfirmDeleteId(null);
                }}
                onConfirm={() => {
                  // The toast reports a failure; the question stays for another answer.
                  remove(preset, focusList).catch(() => {});
                }}
              />
            );
          }
          return (
            <PartnerRow
              key={preset.id}
              ref={focusDeleteWhenDrawn(preset.id)}
              checked={isModelPartnerPresetActive(preset, partner.activePartner)}
              ariaLabel={[
                preset.name,
                ...(isDefault ? [gt`Default`] : []),
                ...(isUnavailable ? [gt`Unavailable`] : []),
                `${description.summary} · ${description.detail}`,
              ].join(" · ")}
              title={preset.name}
              description={`${description.summary} · ${description.detail}`}
              badge={
                <>
                  {isDefault ? (
                    <Badge variant="secondary" size="sm">
                      <T context="marks the partner new threads start with">Default</T>
                    </Badge>
                  ) : null}
                  {isUnavailable ? (
                    <Badge variant="warning" size="sm">
                      <T>Unavailable</T>
                    </Badge>
                  ) : null}
                </>
              }
              onPick={() => {
                partner.selectPreset(preset);
                onClose();
              }}
              {...(props.canEditPresets
                ? {
                    onEdit: () => onOpenEditor(preset),
                    editLabel: gt`Edit ${{ name: preset.name }}`,
                    onDelete: () => setConfirmDeleteId(preset.id),
                    deleteLabel: gt`Delete ${{ name: preset.name }}`,
                    deleteId: preset.id,
                    actionsDisabled: writing,
                  }
                : {})}
            />
          );
        })}
      </div>
      {!partner.draftFollowsDefault && defaultPreset !== undefined ? (
        <Button
          size="xs"
          variant="ghost"
          className="justify-start"
          onClick={() => {
            partner.followDefault();
            onClose();
          }}
        >
          <T>
            Use the default (<Var>{defaultPreset.name}</Var>)
          </T>
        </Button>
      ) : null}
    </div>
  );
}

/** The composer's model partner trigger, its picker popup, and its centered preset editor dialog. */
export function ComposerModelPartnerControl(props: {
  readonly environmentId: EnvironmentId;
  readonly size: ComposerControlSize;
  /** The collapsed composer keeps room for the icon alone. */
  readonly iconOnly?: boolean;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly partner: ComposerModelPartner;
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  /** Whether this connection may save presets from here. */
  readonly canEditPresets: boolean;
  readonly popupAlign: "start" | "end";
  readonly triggerClassName?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const floating = useComposerMenuProps();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const editorSessionRef = useRef(0);
  const activeEditorKeyRef = useRef<number | null>(null);
  const [editing, setEditing] = useState<EditingPresetState>(null);
  const { partner } = props;
  const activePartner = partner.activePartner;
  const triggerLabel =
    activePartner === null ? gt`Partner` : modelPartnerSummary(activePartner, props.catalog, m);
  const unavailable = partner.availability.status === "unavailable";

  const openEditor = (preset: ModelPartnerPreset | null) => {
    const key = editorSessionRef.current + 1;
    editorSessionRef.current = key;
    activeEditorKeyRef.current = key;
    setEditing({ key, preset });
    props.onOpenChange(false);
  };

  const closeEditor = (expectedKey?: number) => {
    if (expectedKey !== undefined && activeEditorKeyRef.current !== expectedKey) return;
    activeEditorKeyRef.current = null;
    setEditing(null);
  };

  const saveFromDialog = (
    session: NonNullable<EditingPresetState>,
    draft: ModelPartnerPresetDraft,
  ) =>
    saveModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      previous: session.preset,
      draft,
      resolve: m,
    }).then((saved) => {
      if (session.preset === null) partner.selectPreset(saved);
      closeEditor(session.key);
    });

  const removeFromDialog = (sessionKey: number, preset: ModelPartnerPreset): Promise<void> =>
    deleteModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      preset,
      resolve: m,
    }).then(() => {
      closeEditor(sessionKey);
    });

  return (
    <>
      <Popover
        modal
        open={props.open}
        onOpenChange={(next) => {
          if (next && props.disabled) return;
          props.onOpenChange(next);
        }}
      >
        <PopoverTrigger
          render={
            <ComposerControl
              ref={triggerRef}
              data-composer-shortcut="composer.partner"
              data-chat-composer-model-partner="true"
              size={props.size}
              disabled={props.disabled}
              aria-pressed={activePartner !== null}
              aria-label={gt`Model partner: ${{ partner: triggerLabel }}`}
              className={cn(
                "min-w-0 shrink",
                unavailable && "text-warning-foreground hover:text-warning-foreground",
                props.triggerClassName,
              )}
            >
              <ComposerControlIcon icon={HandshakeIcon} size={props.size} />
              {props.iconOnly ? null : (
                <span data-composer-control-label className="max-w-48 truncate">
                  {triggerLabel}
                </span>
              )}
            </ComposerControl>
          }
        />
        <PopoverPopup
          {...floating}
          // When closing to open the centered editor dialog, do not steal focus back to the composer.
          finalFocus={editing !== null ? false : floating.finalFocus}
          side="top"
          align={props.popupAlign}
          collisionAvoidance={{ side: "shift", align: "shift" }}
          touchBackdrop
          padding="none"
          width="md"
          className="before:hidden"
        >
          <ModelPartnerPickerBody
            environmentId={props.environmentId}
            partner={partner}
            catalog={props.catalog}
            canEditPresets={props.canEditPresets}
            onOpenEditor={openEditor}
            onClose={() => props.onOpenChange(false)}
          />
        </PopoverPopup>
      </Popover>
      <Dialog
        open={editing !== null}
        onOpenChange={(next) => {
          if (!next) closeEditor();
        }}
      >
        <DialogPopup
          {...floating}
          finalFocus={floating.finalFocus ?? triggerRef}
          className="max-h-[min(82dvh,42rem)] overflow-hidden sm:max-w-lg"
          data-model-partner-editor-dialog="true"
        >
          {editing !== null ? (
            <>
              <DialogHeader className="shrink-0">
                <DialogTitle>
                  {editing.preset === null ? gt`New model partner` : gt`Edit model partner`}
                </DialogTitle>
              </DialogHeader>
              <ModelPartnerPresetEditor
                key={editing.key}
                layout="dialog"
                catalog={props.catalog}
                leadSelection={props.leadSelection}
                initial={editing.preset}
                environmentId={props.environmentId}
                onCancel={() => closeEditor(editing.key)}
                onSave={(draft) => saveFromDialog(editing, draft)}
                {...(props.canEditPresets && editing.preset !== null
                  ? {
                      onDelete: () => removeFromDialog(editing.key, editing.preset!),
                    }
                  : {})}
              />
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}
