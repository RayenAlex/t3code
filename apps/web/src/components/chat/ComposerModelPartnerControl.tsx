import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelPartnerPreset } from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowLeftIcon, CheckIcon, HandshakeIcon, PencilIcon, PlusIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useContext, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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
import { saveModelPartnerPreset } from "./modelPartnerActions";
import type { ComposerModelPartner } from "./useComposerModelPartner";

type EditingPresetState = { readonly preset: ModelPartnerPreset | null } | null;

function PartnerRow(props: {
  readonly checked: boolean;
  /** Spoken for the row: its name, badges and summary with the separators the layout draws. */
  readonly ariaLabel: string;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly badge?: ReactNode;
  readonly onPick: () => void;
  readonly onEdit?: (() => void) | undefined;
  readonly editLabel?: string | undefined;
}) {
  return (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        role="radio"
        aria-checked={props.checked}
        aria-label={props.ariaLabel}
        data-partner-row
        className={cn(COLUMN_ROW, "h-auto min-h-8 py-1")}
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
      {props.onEdit ? (
        <Button size="icon-xs" variant="ghost" aria-label={props.editLabel} onClick={props.onEdit}>
          <PencilIcon />
        </Button>
      ) : null}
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
  readonly leadSelection: ModelSelection | null;
  readonly canEditPresets: boolean;
  readonly editing: EditingPresetState;
  readonly onEditingChange: (next: EditingPresetState) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { editing, onEditingChange, partner } = props;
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

  const save = (draft: ModelPartnerPresetDraft) => {
    const previous = editing?.preset ?? null;
    return saveModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      previous,
      draft,
      resolve: m,
    }).then((saved) => {
      if (previous === null) partner.selectPreset(saved);
      props.onClose();
    });
  };

  if (editing !== null) {
    return (
      <div className="grid w-full min-w-0 grid-cols-1 gap-3 p-3">
        <div className="flex items-center gap-1.5 border-border/60 border-b pb-2">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Back`}
            onClick={() => onEditingChange(null)}
          >
            <ArrowLeftIcon />
          </Button>
          <span className="min-w-0 truncate font-medium text-sm">
            {editing.preset === null ? gt`New model partner` : gt`Edit model partner`}
          </span>
        </div>
        <ModelPartnerPresetEditor
          catalog={props.catalog}
          leadSelection={props.leadSelection}
          initial={editing.preset}
          onCancel={() => onEditingChange(null)}
          onSave={save}
        />
      </div>
    );
  }

  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-1 p-1.5" data-model-partner-picker="true">
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5">
        <span className="font-medium text-muted-foreground text-xs">
          <T>Model partner</T>
        </span>
        {props.canEditPresets ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`New model partner`}
            onClick={() => onEditingChange({ preset: null })}
          >
            <PlusIcon />
          </Button>
        ) : null}
      </div>
      <div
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
            props.onClose();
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
              props.onClose();
            }}
          />
        ) : null}
        {partner.presets.map((preset) => {
          const availability = partner.availabilityOf(preset);
          const description = describeModelPartner(preset, props.catalog, m);
          const isDefault = preset.id === partner.defaultPresetId;
          const isUnavailable = availability.status === "unavailable";
          return (
            <PartnerRow
              key={preset.id}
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
                    <Badge variant="error" size="sm">
                      <T>Unavailable</T>
                    </Badge>
                  ) : null}
                </>
              }
              onPick={() => {
                partner.selectPreset(preset);
                props.onClose();
              }}
              {...(props.canEditPresets
                ? {
                    onEdit: () => onEditingChange({ preset }),
                    editLabel: gt`Edit ${{ name: preset.name }}`,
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
            props.onClose();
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

/** The composer's model partner trigger, and the list and editor its popup holds. */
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
  const floating = useComposerMenuProps();
  const [editing, setEditing] = useState<EditingPresetState>(null);
  const { partner } = props;
  const activePartner = partner.activePartner;
  const triggerLabel =
    activePartner === null ? gt`Partner` : modelPartnerSummary(activePartner, props.catalog, m);
  const unavailable = partner.availability.status === "unavailable";

  return (
    <Popover
      modal
      open={props.open}
      onOpenChange={(next) => {
        if (next && props.disabled) return;
        if (!next) setEditing(null);
        props.onOpenChange(next);
      }}
    >
      <PopoverTrigger
        render={
          <ComposerControl
            data-composer-shortcut="composer.partner"
            data-chat-composer-model-partner="true"
            size={props.size}
            disabled={props.disabled}
            aria-pressed={activePartner !== null}
            aria-label={gt`Model partner: ${{ partner: triggerLabel }}`}
            className={cn(
              "min-w-0 shrink",
              unavailable && "text-destructive hover:text-destructive",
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
        side="top"
        align={props.popupAlign}
        collisionAvoidance={{ side: "shift", align: "shift" }}
        touchBackdrop
        padding="none"
        width={editing !== null ? "lg" : "md"}
        className="before:hidden"
      >
        <ModelPartnerPickerBody
          environmentId={props.environmentId}
          partner={partner}
          catalog={props.catalog}
          leadSelection={props.leadSelection}
          canEditPresets={props.canEditPresets}
          editing={editing}
          onEditingChange={setEditing}
          onClose={() => {
            setEditing(null);
            props.onOpenChange(false);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}
